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
  createBrowserTarget,
  getTargets,
  launchChromeWithExtension,
  removeProfileDir,
  sleep,
  waitFor,
} from "./support/chrome-event-harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const observerPath = path.join(here, "fixtures/session-restore-observer");
const observerWorkerSuffix = "/session-restore-observer.js";
const NEW_TAB_URLS = new Set(["chrome://newtab/", "chrome://new-tab-page/"]);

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

async function waitForExtensionReady(browser) {
  await waitFor(
    () =>
      browser.evaluateWorker(
        'typeof chrome !== "undefined" && chrome.runtime?.id ? true : false'
      ),
    "Observer extension runtime not ready"
  );
}

async function enableRestoreOnStartup(profileDir) {
  const prefsPath = path.join(profileDir, "Default", "Preferences");
  const raw = await readFile(prefsPath, "utf8");
  const prefs = JSON.parse(raw);
  const exitTypeObserved = prefs.profile?.exit_type ?? "missing";
  const exitedCleanlyObserved = prefs.profile?.exited_cleanly;
  prefs.session = { ...(prefs.session ?? {}), restore_on_startup: 1 };
  prefs.profile = { ...(prefs.profile ?? {}), exit_type: "Normal", exited_cleanly: true };
  await writeFile(prefsPath, JSON.stringify(prefs), "utf8");
  return { exitTypeObserved, exitedCleanlyObserved };
}

async function waitForPageTarget(port, predicate, message) {
  return waitFor(async () => {
    const targets = await getTargets(port);
    return targets.find((target) => target.type === "page" && predicate(target));
  }, message);
}

function hasForwardHistoryTo(history, expectedUrl) {
  return (
    history.entries.length >= 3 &&
    history.currentIndex < history.entries.length - 1 &&
    history.entries.slice(history.currentIndex + 1).some((entry) => entry.url === expectedUrl)
  );
}

async function openHttpTab(browser, url, label) {
  await createBrowserTarget(browser.port, url);
  return waitFor(
    () =>
      browser.evaluateWorker(`(async () => {
        const tabs = await chrome.tabs.query({});
        return tabs.find((tab) => tab.url === ${JSON.stringify(url)} && tab.status === "complete") || false;
      })()`),
    `${label}: ${url} did not finish loading`
  );
}

// Construct a non-initial New Tab entry (seed -> New Tab -> Page B -> Back)
// so Chrome 115 does not replace an initial New Tab history entry.
async function createHistoryBearingNewTab(browser, seedUrl, pageBUrl, label) {
  const seedTab = await openHttpTab(browser, seedUrl, `${label}: seed`);
  await browser.evaluateWorker(
    `chrome.tabs.update(${seedTab.id}, { active: true, url: "chrome://newtab/" })`
  );
  await waitFor(
    () =>
      browser.evaluateWorker(`(async () => {
        const tab = await chrome.tabs.get(${seedTab.id});
        return ["chrome://newtab/", "chrome://new-tab-page/"].includes(tab.url) && tab.status === "complete";
      })()`),
    `${label}: New Tab did not finish loading`
  );
  const target = await waitForPageTarget(
    browser.port,
    (candidate) => NEW_TAB_URLS.has(candidate.url),
    `${label}: CDP target for New Tab not found`
  );
  const targetId = target.id ?? target.targetId;
  const connection = await CdpConnection.connect(target.webSocketDebuggerUrl);
  try {
    await connection.send("Page.enable");
    await connection.send("Page.navigate", { url: pageBUrl, transitionType: "typed" });
    await waitFor(
      () =>
        browser.evaluateWorker(`(async () => {
          const tab = await chrome.tabs.get(${seedTab.id});
          return tab.url === ${JSON.stringify(pageBUrl)} && tab.status === "complete";
        })()`),
      `${label}: destination did not load`
    );
    const history = await connection.send("Page.getNavigationHistory");
    const previous = history.entries[history.currentIndex - 1];
    assert.ok(
      previous && NEW_TAB_URLS.has(previous.url),
      `${label}: expected New Tab before destination in history; got ${JSON.stringify(history)}`
    );
    await connection.send("Page.navigateToHistoryEntry", { entryId: previous.id });
    await waitFor(
      () =>
        browser.evaluateWorker(`(async () => {
          const tab = await chrome.tabs.get(${seedTab.id});
          return ["chrome://newtab/", "chrome://new-tab-page/"].includes(tab.url) && tab.status === "complete";
        })()`),
      `${label}: Back navigation to New Tab did not commit`
    );
    const afterBack = await connection.send("Page.getNavigationHistory");
    assert.ok(
      hasForwardHistoryTo(afterBack, pageBUrl),
      `${label}: expected non-initial New Tab with Forward history to ${pageBUrl}; got ${JSON.stringify(afterBack)}`
    );
    return {
      tabId: seedTab.id,
      targetId,
      historyLength: afterBack.entries.length,
      currentIndex: afterBack.currentIndex,
    };
  } finally {
    connection.close();
  }
}

async function getTargetHistory(port, urlPredicate) {
  const target = await waitForPageTarget(
    port,
    urlPredicate,
    "Target for history inspection not found"
  );
  const connection = await CdpConnection.connect(target.webSocketDebuggerUrl);
  try {
    return {
      targetId: target.id ?? target.targetId,
      history: await connection.send("Page.getNavigationHistory"),
    };
  } finally {
    connection.close();
  }
}

function summarizeCreatedEvents(trace) {
  return trace
    .filter((entry) => entry.type === "tabs.onCreated")
    .map((event) => ({
      url: event.tab.url,
      pendingUrl: event.tab.pendingUrl,
      status: event.tab.status,
      wouldMatchFreshRule: event.tab.wouldMatchFreshRule,
    }));
}

test("browser restart and Continue-where-you-left-off session restore characterization", async () => {
  const server = await startFixtureServer();
  const profileDir = await mkdtemp(path.join(os.tmpdir(), "zeutab-restart-char-"));
  const pageA = `${server.baseUrl}/page-a`;
  const seed = `${server.baseUrl}/seed`;
  const pageB = `${server.baseUrl}/page-b`;

  try {
    const first = await launchChromeWithExtension({
      extensionPath: observerPath,
      workerSuffix: observerWorkerSuffix,
      profileDir,
      keepProfileOnClose: true,
    });
    let positiveControlCreated;
    try {
      await waitForExtensionReady(first);

      // Positive control: prove the observer flags a genuinely fresh New Tab birth.
      await first.evaluateWorker("globalThis.__zeutabSessionObserver.clearTrace()");
      const freshTabId = await first.evaluateWorker(
        '(async () => (await chrome.tabs.create({ url: "chrome://newtab/", active: false })).id)()'
      );
      await waitFor(
        () =>
          first.evaluateWorker(`(async () => {
            const tab = await chrome.tabs.get(${freshTabId});
            return tab.status === "complete";
          })()`),
        "Positive-control fresh New Tab did not complete"
      );
      const positiveTrace = await first.evaluateWorker(
        "globalThis.__zeutabSessionObserver.readTrace()"
      );
      positiveControlCreated = summarizeCreatedEvents(positiveTrace);
      assert.ok(
        positiveControlCreated.some((tab) => tab.wouldMatchFreshRule === true),
        `Positive control fresh New Tab did not match fresh rule: ${JSON.stringify(positiveControlCreated)}`
      );
      await first.evaluateWorker(`(async () => { await chrome.tabs.remove(${freshTabId}); })()`);
      await waitFor(
        () =>
          first.evaluateWorker(`(async () => {
            const tabs = await chrome.tabs.query({});
            return !tabs.some((tab) => tab.id === ${freshTabId});
          })()`),
        "Positive-control fresh New Tab did not close"
      );
      await first.evaluateWorker("globalThis.__zeutabSessionObserver.clearTrace()");

      await openHttpTab(first, pageA, "restart-char: pageA");
      await createHistoryBearingNewTab(first, seed, pageB, "restart-char");
      await first.evaluateWorker("globalThis.__zeutabSessionObserver.clearTrace()");
      await sleep(750);
      await first.closeGracefully();
    } catch (error) {
      await first.close();
      throw error;
    }

    const exitState = await enableRestoreOnStartup(profileDir);
    const second = await launchChromeWithExtension({
      extensionPath: observerPath,
      workerSuffix: observerWorkerSuffix,
      profileDir,
      keepProfileOnClose: true,
      initialUrls: [],
    });
    try {
      await waitForExtensionReady(second);
      const restoredTabs = await waitFor(
        async () => {
          const tabs = await second.evaluateWorker("chrome.tabs.query({})");
          const hasA = tabs.some((tab) => tab.url === pageA);
          const hasNtp = tabs.some((tab) => NEW_TAB_URLS.has(tab.url));
          return hasA && hasNtp ? tabs : false;
        },
        "Session restore did not bring back Page A and the history-bearing New Tab",
        15000
      );
      const trace = await second.evaluateWorker("globalThis.__zeutabSessionObserver.readTrace()");
      const startupEvents = trace.filter((entry) => entry.type === "runtime.onStartup");
      const createdTabs = summarizeCreatedEvents(trace);
      const { history: restoredNtpHistory } = await getTargetHistory(second.port, (target) =>
        NEW_TAB_URLS.has(target.url)
      );
      console.log(
        "[session-restore-char]",
        JSON.stringify({
          positiveControlCreated,
          exitState,
          startupEventCount: startupEvents.length,
          createdTabs,
          restoredUrls: restoredTabs.map((tab) => tab.url),
          restoredNtpHistoryLength: restoredNtpHistory.entries.length,
          restoredNtpCurrentIndex: restoredNtpHistory.currentIndex,
          restoredNtpHistoryUrls: restoredNtpHistory.entries.map((entry) => entry.url),
        })
      );
      assert.ok(restoredTabs.some((tab) => tab.url === pageA));
      assert.ok(restoredTabs.some((tab) => NEW_TAB_URLS.has(tab.url)));
      assert.ok(
        hasForwardHistoryTo(restoredNtpHistory, pageB),
        `Restored New Tab did not retain Forward history to ${pageB}: ${JSON.stringify(restoredNtpHistory)}`
      );
      assert.equal(
        createdTabs.some((event) => event.wouldMatchFreshRule),
        false,
        `Session-restored tab matched fresh birth rule: ${JSON.stringify(createdTabs)}`
      );
    } finally {
      await second.closeGracefully();
    }
  } finally {
    await removeProfileDir(profileDir);
    await server.close();
  }
});

test("Ctrl+Shift+T probe and chrome.sessions.restore() reopen characterization", async () => {
  const server = await startFixtureServer();
  const pageA = `${server.baseUrl}/page-a`;
  const seed = `${server.baseUrl}/seed`;
  const pageB = `${server.baseUrl}/page-b`;
  const browser = await launchChromeWithExtension({
    extensionPath: observerPath,
    workerSuffix: observerWorkerSuffix,
  });

  try {
    await waitForExtensionReady(browser);
    await openHttpTab(browser, pageA, "reopen-char: pageA");
    const historyTab = await createHistoryBearingNewTab(browser, seed, pageB, "reopen-char");
    await browser.evaluateWorker("globalThis.__zeutabSessionObserver.clearTrace()");
    const countBeforeClose = await browser.evaluateWorker(
      "(async () => (await chrome.tabs.query({})).length)()"
    );
    await closeBrowserTarget(browser.port, historyTab.targetId);
    await waitFor(
      async () =>
        (await browser.evaluateWorker("(async () => (await chrome.tabs.query({})).length)()")) <
        countBeforeClose,
      "Closed history-bearing New Tab did not close"
    );

    // Attempt a page-level Ctrl+Shift+T key chord to record whether headless-new routes browser shortcuts.
    const activePage = await waitForPageTarget(
      browser.port,
      (target) => target.url === pageA,
      "Active page target for Ctrl+Shift+T probe not found"
    );
    const keyConn = await CdpConnection.connect(activePage.webSocketDebuggerUrl);
    try {
      await keyConn.send("Input.dispatchKeyEvent", {
        type: "rawKeyDown",
        key: "T",
        code: "KeyT",
        windowsVirtualKeyCode: 84,
        nativeVirtualKeyCode: 84,
        modifiers: 10,
      });
      await keyConn.send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "T",
        code: "KeyT",
        windowsVirtualKeyCode: 84,
        nativeVirtualKeyCode: 84,
        modifiers: 10,
      });
    } finally {
      keyConn.close();
    }
    await sleep(1000);
    const shortcutWorked = await browser.evaluateWorker(
      '(async () => (await chrome.tabs.query({})).some((tab) => ["chrome://newtab/", "chrome://new-tab-page/"].includes(tab.url)))()'
    );

    let shortcutProbe = null;
    if (shortcutWorked) {
      const shortcutTrace = await browser.evaluateWorker(
        "globalThis.__zeutabSessionObserver.readTrace()"
      );
      const shortcutCreated = summarizeCreatedEvents(shortcutTrace);
      const { targetId: shortcutTargetId, history: shortcutHistory } = await getTargetHistory(
        browser.port,
        (target) => NEW_TAB_URLS.has(target.url)
      );
      shortcutProbe = {
        createdTabs: shortcutCreated,
        historyLength: shortcutHistory.entries.length,
        currentIndex: shortcutHistory.currentIndex,
        historyUrls: shortcutHistory.entries.map((entry) => entry.url),
      };
      assert.ok(
        shortcutCreated.length >= 1,
        "Expected at least one tabs.onCreated event on Ctrl+Shift+T reopen"
      );
      assert.ok(
        hasForwardHistoryTo(shortcutHistory, pageB),
        `Ctrl+Shift+T reopened New Tab did not retain Forward history: ${JSON.stringify(shortcutHistory)}`
      );
      assert.equal(
        shortcutCreated.some((event) => event.wouldMatchFreshRule),
        false,
        `Ctrl+Shift+T reopened New Tab matched fresh birth rule: ${JSON.stringify(shortcutCreated)}`
      );

      // Close again and clear trace so chrome.sessions.restore() is always exercised directly.
      const countBeforeSecondClose = await browser.evaluateWorker(
        "(async () => (await chrome.tabs.query({})).length)()"
      );
      await closeBrowserTarget(browser.port, shortcutTargetId);
      await waitFor(
        async () =>
          (await browser.evaluateWorker("(async () => (await chrome.tabs.query({})).length)()")) <
          countBeforeSecondClose,
        "Ctrl+Shift+T reopened New Tab did not close before sessions.restore()"
      );
      await browser.evaluateWorker("globalThis.__zeutabSessionObserver.clearTrace()");
    }

    await browser.evaluateWorker("(async () => { await chrome.sessions.restore(); return true; })()");
    await waitFor(
      () =>
        browser.evaluateWorker(
          '(async () => (await chrome.tabs.query({})).some((tab) => ["chrome://newtab/", "chrome://new-tab-page/"].includes(tab.url)))()'
        ),
      "chrome.sessions.restore() did not reopen the closed history-bearing New Tab"
    );

    const restoreTrace = await browser.evaluateWorker(
      "globalThis.__zeutabSessionObserver.readTrace()"
    );
    const restoreCreated = summarizeCreatedEvents(restoreTrace);
    const { history: restoreHistory } = await getTargetHistory(browser.port, (target) =>
      NEW_TAB_URLS.has(target.url)
    );
    const sessionsRestore = {
      createdTabs: restoreCreated,
      historyLength: restoreHistory.entries.length,
      currentIndex: restoreHistory.currentIndex,
      historyUrls: restoreHistory.entries.map((entry) => entry.url),
    };
    console.log(
      "[reopen-tab-char]",
      JSON.stringify({
        shortcutWorked,
        shortcutProbe,
        sessionsRestore,
      })
    );
    assert.ok(
      restoreCreated.length >= 1,
      "Expected at least one tabs.onCreated event on chrome.sessions.restore()"
    );
    assert.ok(
      hasForwardHistoryTo(restoreHistory, pageB),
      `sessions.restore() reopened New Tab did not retain Forward history: ${JSON.stringify(restoreHistory)}`
    );
    assert.equal(
      restoreCreated.some((event) => event.wouldMatchFreshRule),
      false,
      `sessions.restore() reopened New Tab matched fresh birth rule: ${JSON.stringify(restoreCreated)}`
    );
  } finally {
    await browser.close();
    await server.close();
  }
});
