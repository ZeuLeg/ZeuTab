import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  activateBrowserTarget,
  closeBrowserTarget,
  connectBrowser,
  createBrowserTarget,
  getTargets,
  launchChromeWithExtension,
  targetForUrl,
  waitFor,
} from "./support/chrome-event-harness.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OBSERVER_PATH = path.resolve(__dirname, "fixtures/event-observer");
const NEW_TAB_URLS = new Set(["chrome://newtab/", "chrome://new-tab-page/"]);
const TRACE_PREFIX = "zeutab-event:";
const syntheticUrl = (name) => `data:text/html,zeutab-${name}`;

async function extensionEval(browser, body) {
  return browser.evaluateWorker(`(async () => { ${body} })()`);
}

async function flushTrace(browser) {
  await extensionEval(
    browser,
    "await globalThis.__zeutabEventObserver.flush(); return true;"
  );
}

async function clearTrace(browser) {
  await flushTrace(browser);
  await extensionEval(browser, "await chrome.storage.session.clear(); return true;");
}

async function readTrace(browser) {
  await flushTrace(browser);
  return extensionEval(
    browser,
    `const stored = await chrome.storage.session.get(null);
     return Object.entries(stored)
       .filter(([key]) => key.startsWith(${JSON.stringify(TRACE_PREFIX)}))
       .map(([, value]) => value)
       .sort((a, b) => {
         if (a.workerInstanceId === b.workerInstanceId) return a.sequence - b.sequence;
         return a.wallTimeMs - b.wallTimeMs;
       });`
  );
}

async function waitForTrace(browser, predicate, message, timeoutMs = 5000) {
  return waitFor(async () => {
    const trace = await readTrace(browser);
    return predicate(trace) ? trace : false;
  }, message, timeoutMs);
}

async function tabs(browser, query = {}) {
  return extensionEval(
    browser,
    `const tabs = await chrome.tabs.query(${JSON.stringify(query)});
     return tabs.map((tab) => ({
       id: tab.id,
       windowId: tab.windowId,
       index: tab.index,
       active: tab.active,
       pinned: tab.pinned,
       status: tab.status,
       url: tab.url,
       pendingUrl: tab.pendingUrl,
     }));`
  );
}

function relevant(trace) {
  return trace.filter(
    (event) =>
      event.type.startsWith("tabs.") ||
      event.type.startsWith("windows.") ||
      event.type === "worker.started"
  );
}

function closeEvents(trace) {
  return trace.filter(
    (event) => event.type === "tabs.onActivated" || event.type === "tabs.onRemoved"
  );
}

function printTrace(name, trace) {
  console.log(`ZEUTAB_EVENT_TRACE ${name} ${JSON.stringify(relevant(trace))}`);
}

function assertActiveCloseTrace(trace, removedTabId, windowId) {
  const events = closeEvents(trace);
  assert.equal(events.length, 2);
  assert.equal(events[0].type, "tabs.onRemoved");
  assert.equal(events[0].tabId, removedTabId);
  assert.equal(events[0].removeInfo.windowId, windowId);
  assert.equal(events[0].removeInfo.isWindowClosing, false);
  assert.equal(events[1].type, "tabs.onActivated");
  assert.equal(events[1].info.windowId, windowId);
  assert.notEqual(events[1].info.tabId, removedTabId);
  return events[1].info.tabId;
}

function assertSwitchThenCloseTrace(trace, oldTabId, newTabId, windowId) {
  const events = closeEvents(trace);
  assert.equal(events.length, 2);
  assert.equal(events[0].type, "tabs.onActivated");
  assert.equal(events[0].info.tabId, newTabId);
  assert.equal(events[0].info.windowId, windowId);
  assert.equal(events[1].type, "tabs.onRemoved");
  assert.equal(events[1].tabId, oldTabId);
  assert.equal(events[1].removeInfo.windowId, windowId);
  assert.equal(events[1].removeInfo.isWindowClosing, false);
}

async function tabForUrl(browser, url) {
  return waitFor(
    async () => (await tabs(browser)).find((tab) => tab.url === url),
    `No tab for ${url}`
  );
}

async function createTarget(browser, name) {
  const url = syntheticUrl(name);
  const targetId = await createBrowserTarget(browser.port, url);
  await targetForUrl(browser.port, url);
  const tab = await tabForUrl(browser, url);
  return { url, targetId, tabId: tab.id, windowId: tab.windowId };
}

async function activeTab(browser, windowId) {
  const found = await tabs(browser, { windowId, active: true });
  return found[0];
}

async function waitForActiveTab(browser, tabId, windowId) {
  return waitFor(async () => {
    const active = await activeTab(browser, windowId);
    return active?.id === tabId ? active : false;
  }, `Tab ${tabId} did not become active in window ${windowId}`);
}

async function anchorTab(browser, windowId) {
  const found = await tabs(browser, { windowId });
  return found.find(
    (tab) => NEW_TAB_URLS.has(tab.url) || NEW_TAB_URLS.has(tab.pendingUrl)
  );
}

test("characterize real Chrome tab event ordering", { timeout: 120000 }, async (t) => {
  const browser = await launchChromeWithExtension({
    extensionPath: OBSERVER_PATH,
    workerSuffix: "/zeutab-event-observer.js",
  });
  t.after(() => browser.close());

  await t.test("active non-anchor close", async () => {
    const a = await createTarget(browser, "active-close-a");
    await activateBrowserTarget(browser.port, a.targetId);
    await waitForActiveTab(browser, a.tabId, a.windowId);
    await clearTrace(browser);
    await closeBrowserTarget(browser.port, a.targetId);
    const trace = await waitForTrace(
      browser,
      (candidate) => closeEvents(candidate).length >= 2,
      "Active-close trace did not contain removal and replacement activation"
    );
    printTrace("active-close", trace);
    assertActiveCloseTrace(trace, a.tabId, a.windowId);
  });

  await t.test("background tab close", async () => {
    const a = await createTarget(browser, "background-close-a");
    const b = await createTarget(browser, "background-close-b");
    await activateBrowserTarget(browser.port, b.targetId);
    await waitForActiveTab(browser, b.tabId, b.windowId);
    await clearTrace(browser);
    await closeBrowserTarget(browser.port, a.targetId);
    const trace = await waitForTrace(
      browser,
      (candidate) =>
        candidate.some(
          (event) => event.type === "tabs.onRemoved" && event.tabId === a.tabId
        ),
      "Background-close trace did not contain the removal"
    );
    printTrace("background-close", trace);
    const events = closeEvents(trace);
    assert.equal(events.length, 1);
    assert.equal(events[0].type, "tabs.onRemoved");
    assert.equal(events[0].tabId, a.tabId);
    assert.equal(events[0].removeInfo.windowId, a.windowId);
    assert.equal(events[0].removeInfo.isWindowClosing, false);
  });

  await t.test("active New Tab close", async () => {
    const targetId = await createBrowserTarget(browser.port, "chrome://newtab/");
    await activateBrowserTarget(browser.port, targetId);
    const current = await waitFor(async () => {
      const active = (await tabs(browser, { active: true }))[0];
      return active && NEW_TAB_URLS.has(active.url) ? active : false;
    }, "New Tab did not become active");
    const windowId = current.windowId;
    const anchor = await anchorTab(browser, windowId);
    assert.ok(anchor?.active);
    await clearTrace(browser);
    await closeBrowserTarget(browser.port, targetId);
    const trace = await waitForTrace(
      browser,
      (candidate) => closeEvents(candidate).length >= 2,
      "Active-anchor trace did not contain removal and replacement activation"
    );
    printTrace("active-anchor-close", trace);
    assertActiveCloseTrace(trace, anchor.id, windowId);
  });

  await t.test("switch then immediately close old tab", async () => {
    const a = await createTarget(browser, "switch-close-a");
    const b = await createTarget(browser, "switch-close-b");
    await activateBrowserTarget(browser.port, a.targetId);
    await waitForActiveTab(browser, a.tabId, a.windowId);
    await clearTrace(browser);
    const connection = await connectBrowser(browser.port);
    try {
      await connection.send("Target.activateTarget", { targetId: b.targetId });
      await connection.send("Target.closeTarget", { targetId: a.targetId });
    } finally {
      connection.close();
    }
    const trace = await waitForTrace(
      browser,
      (candidate) => closeEvents(candidate).length >= 2,
      "Switch-close trace did not contain activation and removal"
    );
    printTrace("switch-then-close-old", trace);
    assertSwitchThenCloseTrace(trace, a.tabId, b.tabId, a.windowId);
  });

  await t.test("samples active-close and switch-close ordering", async () => {
    const samples = [];
    for (let index = 0; index < 5; index += 1) {
      const active = await createTarget(browser, `sample-active-${index}`);
      await activateBrowserTarget(browser.port, active.targetId);
      await waitForActiveTab(browser, active.tabId, active.windowId);
      await clearTrace(browser);
      await closeBrowserTarget(browser.port, active.targetId);
      const activeTrace = await waitForTrace(
        browser,
        (candidate) => closeEvents(candidate).length >= 2,
        `Active-close sample ${index} did not complete`
      );
      const replacementTabId = assertActiveCloseTrace(
        activeTrace,
        active.tabId,
        active.windowId
      );
      samples.push({
        scenario: "active-close",
        removedTabId: active.tabId,
        replacementTabId,
        windowId: active.windowId,
        signature: closeEvents(activeTrace).map((event) => event.type),
      });

      const a = await createTarget(browser, `sample-switch-a-${index}`);
      const b = await createTarget(browser, `sample-switch-b-${index}`);
      await activateBrowserTarget(browser.port, a.targetId);
      await waitForActiveTab(browser, a.tabId, a.windowId);
      await clearTrace(browser);
      const connection = await connectBrowser(browser.port);
      try {
        await connection.send("Target.activateTarget", { targetId: b.targetId });
        await connection.send("Target.closeTarget", { targetId: a.targetId });
      } finally {
        connection.close();
      }
      const switchTrace = await waitForTrace(
        browser,
        (candidate) => closeEvents(candidate).length >= 2,
        `Switch-close sample ${index} did not complete`
      );
      assertSwitchThenCloseTrace(switchTrace, a.tabId, b.tabId, a.windowId);
      samples.push({
        scenario: "switch-close-old",
        removedTabId: a.tabId,
        activatedTabId: b.tabId,
        windowId: a.windowId,
        signature: closeEvents(switchTrace).map((event) => event.type),
      });
      await closeBrowserTarget(browser.port, b.targetId);
    }
    console.log(`ZEUTAB_EVENT_ORDER_SAMPLES ${JSON.stringify(samples)}`);
    assert.equal(samples.length, 10);
  });

  await t.test("repeated active closes", async () => {
    const items = [];
    for (let index = 0; index < 4; index += 1) {
      items.push(await createTarget(browser, `repeat-${index}`));
    }
    await activateBrowserTarget(browser.port, items[3].targetId);
    await waitForActiveTab(browser, items[3].tabId, items[3].windowId);

    const samples = [];
    for (let index = 0; index < 3; index += 1) {
      const current = await activeTab(browser, items[3].windowId);
      assert.ok(current);
      const target = await targetForUrl(browser.port, current.url);
      await clearTrace(browser);
      await closeBrowserTarget(browser.port, target.id ?? target.targetId);
      const trace = await waitForTrace(
        browser,
        (candidate) => closeEvents(candidate).length >= 2,
        `Repeated active-close sample ${index} did not complete`
      );
      const replacementTabId = assertActiveCloseTrace(
        trace,
        current.id,
        current.windowId
      );
      printTrace(`repeated-active-close-${index}`, trace);
      samples.push({ removedTabId: current.id, replacementTabId });
    }
    assert.equal(samples.length, 3);
  });

  await t.test("move a tab within a window", async () => {
    const a = await createTarget(browser, "move-within-window");
    await clearTrace(browser);
    await extensionEval(
      browser,
      `await chrome.tabs.move(${a.tabId}, { index: 0 }); return true;`
    );
    const trace = await waitForTrace(
      browser,
      (candidate) =>
        candidate.some(
          (event) => event.type === "tabs.onMoved" && event.tabId === a.tabId
        ),
      "Within-window move trace did not contain onMoved"
    );
    printTrace("move-within-window", trace);
    const moved = trace.filter(
      (event) => event.type === "tabs.onMoved" && event.tabId === a.tabId
    );
    assert.equal(moved.length, 1);
    assert.equal(moved[0].moveInfo.windowId, a.windowId);
    assert.equal(moved[0].moveInfo.toIndex, 0);
  });

  await t.test("move an active tab between windows", async () => {
    const sourceReplacement = await createTarget(browser, "move-source-replacement");
    const a = await createTarget(browser, "move-between-windows");
    assert.equal(sourceReplacement.windowId, a.windowId);
    await activateBrowserTarget(browser.port, a.targetId);
    await waitForActiveTab(browser, a.tabId, a.windowId);

    const secondWindow = await extensionEval(
      browser,
      `const win = await chrome.windows.create({
         url: ${JSON.stringify(syntheticUrl("second-window"))},
         focused: false,
       });
       return { id: win.id };`
    );
    assert.ok(Number.isInteger(secondWindow.id));
    await waitFor(async () => {
      const found = await tabs(browser, { windowId: secondWindow.id });
      return found.length > 0 ? found : false;
    }, "Second window did not expose its initial tab");

    await activateBrowserTarget(browser.port, a.targetId);
    await waitForActiveTab(browser, a.tabId, a.windowId);
    await clearTrace(browser);
    await extensionEval(
      browser,
      `await chrome.tabs.move(${a.tabId}, {
         windowId: ${secondWindow.id},
         index: 0,
       });
       return true;`
    );
    const trace = await waitForTrace(
      browser,
      (candidate) =>
        candidate.some(
          (event) => event.type === "tabs.onAttached" && event.tabId === a.tabId
        ),
      "Cross-window move trace did not contain onAttached"
    );
    printTrace("move-between-windows", trace);

    const scoped = trace.filter(
      (event) =>
        (event.type === "tabs.onDetached" && event.tabId === a.tabId) ||
        (event.type === "tabs.onAttached" && event.tabId === a.tabId) ||
        (event.type === "tabs.onActivated" && event.info.windowId === a.windowId)
    );
    assert.equal(scoped.length, 3);
    assert.equal(scoped[0].type, "tabs.onDetached");
    assert.equal(scoped[0].tabId, a.tabId);
    assert.equal(scoped[0].detachInfo.oldWindowId, a.windowId);
    assert.equal(scoped[1].type, "tabs.onActivated");
    assert.equal(scoped[1].info.windowId, a.windowId);
    assert.notEqual(scoped[1].info.tabId, a.tabId);
    assert.equal(scoped[2].type, "tabs.onAttached");
    assert.equal(scoped[2].tabId, a.tabId);
    assert.equal(scoped[2].attachInfo.newWindowId, secondWindow.id);
    assert.equal(scoped[2].attachInfo.newPosition, 0);

    await extensionEval(
      browser,
      `await chrome.windows.remove(${secondWindow.id}); return true;`
    );
  });

  await t.test("service worker naturally idles and wakes on a tab event", async () => {
    await clearTrace(browser);
    await waitFor(
      async () =>
        !(await getTargets(browser.port)).some(
          (target) =>
            target.type === "service_worker" &&
            target.url.endsWith("/zeutab-event-observer.js")
        ),
      "Observer worker did not become idle",
      45000
    );

    const url = syntheticUrl("worker-restart");
    await createBrowserTarget(browser.port, url);
    await browser.findWorker(5000);
    const trace = await waitForTrace(
      browser,
      (candidate) =>
        candidate.some((event) => event.type === "worker.started") &&
        candidate.some(
          (event) =>
            event.type === "tabs.onCreated" &&
            (event.tab.url === url || event.tab.pendingUrl === url)
        ),
      "Worker did not restart and receive the synthetic tab event",
      5000
    );
    printTrace("worker-restart", trace);
    assert.equal(trace[0].type, "worker.started");
  });
});
