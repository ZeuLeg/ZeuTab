import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  CdpConnection,
  closeBrowserTarget,
  connectBrowser,
  createBrowserTarget,
  getTargets,
  launchChromeWithExtension,
  removeProfileDir,
  sleep,
  waitFor,
} from "./support/chrome-event-harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const EXTENSION_PATH = process.env.ZEUTAB_EXTENSION_PATH
  ? path.resolve(process.env.ZEUTAB_EXTENSION_PATH)
  : path.resolve(here, "../dist");
const OBSERVER_PATH = path.join(here, "fixtures/session-restore-observer");
const ZEUTAB_WORKER_SUFFIX = "/src/background.js";
const OBSERVER_WORKER_SUFFIX = "/session-restore-observer.js";
const NEW_TAB_URLS = new Set(["chrome://newtab/", "chrome://new-tab-page/"]);
console.log(`[session-restore-guard] extensionPath=${EXTENSION_PATH}`);

function isAnchor(tab) {
  if (
    tab.pinned ||
    tab.groupId !== -1 ||
    (typeof tab.splitViewId === "number" && tab.splitViewId !== -1)
  ) {
    return false;
  }
  if (tab.pendingUrl && !NEW_TAB_URLS.has(tab.pendingUrl)) return false;
  return NEW_TAB_URLS.has(tab.url) || NEW_TAB_URLS.has(tab.pendingUrl);
}

function hasForwardHistoryTo(history, expectedUrl) {
  return (
    history.entries.length >= 3 &&
    history.currentIndex < history.entries.length - 1 &&
    history.entries.slice(history.currentIndex + 1).some((entry) => entry.url === expectedUrl)
  );
}

async function startFixtureServer() {
  const server = createServer((req, res) => {
    const label =
      req.url === "/page-b" ? "Page B" : req.url === "/seed" ? "Seed" : "Page A";
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><title>${label}</title><p>${label}</p>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function waitForZeuTabReady(browser) {
  return waitFor(
    () =>
      browser.evaluateWorker(
        'typeof chrome !== "undefined" && chrome.runtime?.id ? chrome.runtime.getURL("ui/consent.html") : false'
      ),
    "ZeuTab extension runtime not ready"
  );
}

async function queryTabs(browser, query = {}) {
  return browser.evaluateWorker(`(async () => {
    const tabs = await chrome.tabs.query(${JSON.stringify(query)});
    return tabs.map((tab) => ({
      id: tab.id,
      windowId: tab.windowId,
      index: tab.index,
      active: tab.active,
      pinned: tab.pinned,
      groupId: tab.groupId,
      splitViewId: tab.splitViewId,
      status: tab.status,
      url: tab.url,
      pendingUrl: tab.pendingUrl,
    }));
  })()`);
}

async function waitForInvariant(browser, windowId, timeoutMs = 10000) {
  let lastTabs = [];
  try {
    return await waitFor(
      async () => {
        const tabs = await queryTabs(browser, { windowId });
        lastTabs = tabs;
        const anchors = tabs.filter(isAnchor);
        return anchors.length === 1 && anchors[0].index === tabs.length - 1
          ? { windowId, tabs, anchor: anchors[0] }
          : false;
      },
      `Window ${windowId} did not converge to one rightmost New Tab`,
      timeoutMs
    );
  } catch (error) {
    throw new Error(`${error.message}; tabs=${JSON.stringify(lastTabs)}`, { cause: error });
  }
}

async function enableRestoreOnStartup(profileDir) {
  const prefsPath = path.join(profileDir, "Default", "Preferences");
  const prefs = JSON.parse(await readFile(prefsPath, "utf8"));
  prefs.session = { ...(prefs.session ?? {}), restore_on_startup: 1 };
  prefs.profile = { ...(prefs.profile ?? {}), exit_type: "Normal", exited_cleanly: true };
  await writeFile(prefsPath, JSON.stringify(prefs), "utf8");
}

async function findNtpWithForwardHistory(port, expectedUrl) {
  const targets = (await getTargets(port)).filter(
    (target) => target.type === "page" && NEW_TAB_URLS.has(target.url)
  );
  for (const target of targets) {
    const connection = await CdpConnection.connect(target.webSocketDebuggerUrl);
    try {
      const history = await connection.send("Page.getNavigationHistory");
      if (hasForwardHistoryTo(history, expectedUrl)) {
        return {
          targetId: target.id ?? target.targetId,
          historyLength: history.entries.length,
          currentIndex: history.currentIndex,
        };
      }
    } finally {
      connection.close();
    }
  }
  return null;
}

async function wakeObserverWorker(port) {
  const existing = (await getTargets(port)).find(
    (target) => target.type === "service_worker" && target.url.endsWith(OBSERVER_WORKER_SUFFIX)
  );
  if (existing) return existing;

  const browserConn = await connectBrowser(port);
  const registrations = new Map();
  const versions = new Map();
  const stopReg = browserConn.on("ServiceWorker.workerRegistrationUpdated", ({ registrations: list = [] }) => {
    for (const reg of list) {
      if (reg.isDeleted) registrations.delete(reg.registrationId);
      else registrations.set(reg.registrationId, reg);
    }
  });
  const stopVer = browserConn.on("ServiceWorker.workerVersionUpdated", ({ versions: list = [] }) => {
    for (const ver of list) versions.set(ver.versionId, ver);
  });
  try {
    await browserConn.send("ServiceWorker.enable");
    const scopeURL = await waitFor(() => {
      for (const ver of versions.values()) {
        if (ver.scriptURL?.startsWith("chrome-extension://") && ver.scriptURL.endsWith(OBSERVER_WORKER_SUFFIX)) {
          return registrations.get(ver.registrationId)?.scopeURL ?? false;
        }
      }
      return false;
    }, "Companion observer registration not found");
    await browserConn.send("ServiceWorker.startWorker", { scopeURL });
  } finally {
    stopReg();
    stopVer();
    try {
      await browserConn.send("ServiceWorker.disable");
    } catch {
      // Diagnostic connection may close during worker startup.
    }
    browserConn.close();
  }
  return waitFor(
    async () =>
      (await getTargets(port)).find(
        (target) => target.type === "service_worker" && target.url.endsWith(OBSERVER_WORKER_SUFFIX)
      ),
    "Companion observer service worker did not start"
  );
}

test(
  "real ZeuTab preserves history-bearing New Tabs across restart and sessions.restore()",
  { timeout: 90000 },
  async () => {
    const server = await startFixtureServer();
    const profileDir = await mkdtemp(path.join(os.tmpdir(), "zeutab-session-restore-guard-"));
    const pageA = `${server.baseUrl}/page-a`;
    const seed = `${server.baseUrl}/seed`;
    const pageB = `${server.baseUrl}/page-b`;

    try {
      const first = await launchChromeWithExtension({
        extensionPath: EXTENSION_PATH,
        workerSuffix: ZEUTAB_WORKER_SUFFIX,
        additionalExtensionPaths: [OBSERVER_PATH],
        profileDir,
        keepProfileOnClose: true,
      });
      try {
        const settingsUrl = await waitForZeuTabReady(first);
        const settingsTarget = await waitFor(
          async () =>
            (await getTargets(first.port)).find(
              (target) => target.type === "page" && target.url === settingsUrl
            ),
          "Consent settings page did not open"
        );
        const settingsConn = await CdpConnection.connect(settingsTarget.webSocketDebuggerUrl);
        try {
          await waitFor(
            () => settingsConn.evaluate('document.querySelector("#enable")?.disabled === false'),
            "Consent enable button not ready"
          );
          await settingsConn.evaluate('document.querySelector("#enable").click()');
          await waitFor(
            () => settingsConn.evaluate('document.querySelector("#disable")?.disabled === false'),
            "Consent did not enable"
          );
          assert.equal(
            await first.evaluateWorker(
              '(async () => (await chrome.storage.local.get("consentVersion")).consentVersion)()'
            ),
            1
          );
        } finally {
          settingsConn.close();
        }
        await closeBrowserTarget(first.port, settingsTarget.id ?? settingsTarget.targetId);

        await createBrowserTarget(first.port, pageA);
        const pageATab = await waitFor(
          async () =>
            (await queryTabs(first)).find(
              (tab) => tab.url === pageA && tab.status === "complete"
            ) || false,
          "Page A did not load before restart"
        );
        const windowId = pageATab.windowId;
        await waitForInvariant(first, windowId);

        // Build a non-initial history-bearing New Tab (seed -> New Tab -> Page B -> Back).
        await createBrowserTarget(first.port, seed);
        const seedTab = await waitFor(
          async () =>
            (await queryTabs(first, { windowId })).find(
              (tab) => tab.url === seed && tab.status === "complete"
            ) || false,
          "Seed page did not load"
        );
        await first.evaluateWorker(
          `chrome.tabs.update(${seedTab.id}, { active: true, url: "chrome://newtab/" })`
        );
        await waitFor(
          async () => {
            const tabs = await queryTabs(first, { windowId });
            const anchors = tabs.filter(isAnchor);
            return (
              anchors.length === 1 &&
              anchors[0].id === seedTab.id &&
              anchors[0].index === tabs.length - 1
            );
          },
          "Explicit New Tab entry did not become rightmost anchor"
        );
        const ntpTarget = await waitFor(
          async () =>
            (await getTargets(first.port)).find(
              (target) => target.type === "page" && NEW_TAB_URLS.has(target.url)
            ) || false,
          "New Tab CDP target not found"
        );
        const ntpConn = await CdpConnection.connect(ntpTarget.webSocketDebuggerUrl);
        try {
          await ntpConn.send("Page.enable");
          await ntpConn.send("Page.navigate", { url: pageB, transitionType: "typed" });
          await waitFor(
            async () =>
              (await queryTabs(first, { windowId })).some(
                (tab) => tab.id === seedTab.id && tab.url === pageB && tab.status === "complete"
              ),
            "Page B did not commit"
          );
          const beforeBack = await ntpConn.send("Page.getNavigationHistory");
          const previous = beforeBack.entries[beforeBack.currentIndex - 1];
          assert.ok(
            previous && NEW_TAB_URLS.has(previous.url),
            `Expected New Tab before Page B in history; got ${JSON.stringify(beforeBack)}`
          );
          await ntpConn.send("Page.navigateToHistoryEntry", { entryId: previous.id });
          await waitFor(
            async () =>
              (await queryTabs(first, { windowId })).some(
                (tab) =>
                  tab.id === seedTab.id &&
                  NEW_TAB_URLS.has(tab.url) &&
                  tab.status === "complete"
              ),
            "Back navigation to New Tab did not commit"
          );
          const afterBack = await ntpConn.send("Page.getNavigationHistory");
          assert.ok(
            hasForwardHistoryTo(afterBack, pageB),
            `Pre-restart New Tab lacked Forward history: ${JSON.stringify(afterBack)}`
          );
        } finally {
          ntpConn.close();
        }
        await waitForInvariant(first, windowId);
        await sleep(750);
        await first.closeGracefully();
      } catch (error) {
        await first.close();
        throw error;
      }

      await enableRestoreOnStartup(profileDir);
      const second = await launchChromeWithExtension({
        extensionPath: EXTENSION_PATH,
        workerSuffix: ZEUTAB_WORKER_SUFFIX,
        additionalExtensionPaths: [OBSERVER_PATH],
        profileDir,
        keepProfileOnClose: true,
        initialUrls: [],
      });
      try {
        await waitForZeuTabReady(second);
        assert.equal(
          await second.evaluateWorker(
            '(async () => (await chrome.storage.local.get("consentVersion")).consentVersion)()'
          ),
          1,
          "Consent version must persist across browser restart"
        );

        const restoredPageA = await waitFor(
          async () => (await queryTabs(second)).find((tab) => tab.url === pageA) || false,
          "Restored Page A tab not found after restart",
          15000
        );
        const restoredWindowId = restoredPageA.windowId;
        await waitFor(
          async () =>
            (await queryTabs(second, { windowId: restoredWindowId })).some((tab) =>
              NEW_TAB_URLS.has(tab.url)
            ),
          "Restored New Tab not found after restart",
          15000
        );
        await sleep(750);
        const afterRestart = await findNtpWithForwardHistory(second.port, pageB);
        assert.ok(
          afterRestart,
          "ZeuTab must preserve restored history-bearing New Tab and its Forward history after restart"
        );

        const tabsBeforeClose = await queryTabs(second, { windowId: restoredWindowId });
        const ntpIdsBeforeClose = new Set(
          tabsBeforeClose.filter((tab) => NEW_TAB_URLS.has(tab.url)).map((tab) => tab.id)
        );
        await closeBrowserTarget(second.port, afterRestart.targetId);

        const replacement = await waitFor(
          async () => {
            const tabs = await queryTabs(second, { windowId: restoredWindowId });
            const anchors = tabs.filter(isAnchor);
            return anchors.length === 1 &&
              anchors[0].index === tabs.length - 1 &&
              !ntpIdsBeforeClose.has(anchors[0].id)
              ? anchors[0]
              : false;
          },
          "ZeuTab did not create a fresh rightmost replacement anchor after closing restored New Tab"
        );

        const observerWorker = await wakeObserverWorker(second.port);
        const observerConn = await CdpConnection.connect(observerWorker.webSocketDebuggerUrl);
        try {
          await observerConn.evaluate(
            "(async () => { await chrome.sessions.restore(); return true; })()"
          );
        } finally {
          observerConn.close();
        }

        const converged = await waitForInvariant(second, restoredWindowId, 15000);
        await sleep(750);
        const settled = await waitForInvariant(second, restoredWindowId, 10000);
        const afterReopen = await findNtpWithForwardHistory(second.port, pageB);
        console.log(
          "[session-restore-guard]",
          JSON.stringify({
            afterRestart,
            replacementAnchorId: replacement.id,
            convergedAnchorId: converged.anchor.id,
            settledAnchorId: settled.anchor.id,
            afterReopen,
            settledTabCount: settled.tabs.length,
          })
        );
        assert.ok(
          afterReopen,
          "ZeuTab must preserve a history-bearing New Tab reopened via sessions.restore() and its Forward history"
        );
        assert.notEqual(
          settled.anchor.id,
          replacement.id,
          "ZeuTab should retain the reopened history-bearing New Tab instead of keeping the fresh disposable anchor"
        );
      } finally {
        await second.closeGracefully();
      }
    } finally {
      await removeProfileDir(profileDir);
      await server.close();
    }
  }
);
