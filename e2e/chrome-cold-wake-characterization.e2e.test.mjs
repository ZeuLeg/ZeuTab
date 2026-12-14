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
  waitFor,
} from "./support/chrome-event-harness.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OBSERVER_PATH = path.resolve(__dirname, "fixtures/cold-wake-observer");
const WORKER_SUFFIX = "/cold-wake-observer.js";
const TRACE_PREFIX = "zeutab-cold-trace:";
const ACTIVE_PREFIX = "zeutab-cold-active:";
const syntheticUrl = (name) => `data:text/html,zeutab-cold-${name}`;

async function extensionEval(browser, body) {
  return browser.evaluateWorker(`(async () => { ${body} })()`);
}

async function flush(browser) {
  await extensionEval(browser, "await globalThis.__zeutabColdWakeObserver.flush(); return true;");
}

async function clearTrace(browser) {
  await extensionEval(browser, "await globalThis.__zeutabColdWakeObserver.clearTrace(); return true;");
}

async function readTrace(browser) {
  await flush(browser);
  return extensionEval(
    browser,
    `const stored = await chrome.storage.session.get(null);
     return Object.entries(stored)
       .filter(([key]) => key.startsWith(${JSON.stringify(TRACE_PREFIX)}))
       .map(([, value]) => value)
       .sort((a, b) => a.wallTimeMs - b.wallTimeMs || a.sequence - b.sequence);`
  );
}

async function readActiveHint(browser, windowId) {
  return extensionEval(
    browser,
    `const key = ${JSON.stringify(ACTIVE_PREFIX)} + ${JSON.stringify("")} + ${windowId};
     const stored = await chrome.storage.session.get(key);
     return stored?.[key] ?? null;`
  );
}

async function tabs(browser, query = {}) {
  return extensionEval(
    browser,
    `const tabs = await chrome.tabs.query(${JSON.stringify(query)});
     return tabs.map((tab) => ({ id: tab.id, windowId: tab.windowId, active: tab.active, url: tab.url }));`
  );
}

async function tabForUrl(browser, url) {
  return waitFor(
    async () => (await tabs(browser)).find((tab) => tab.url === url) || false,
    `No tab for ${url}`
  );
}

async function createTarget(browser, name) {
  const url = syntheticUrl(name);
  const targetId = await createBrowserTarget(browser.port, url);
  const tab = await tabForUrl(browser, url);
  return { targetId, tabId: tab.id, windowId: tab.windowId, url };
}

async function waitActive(browser, windowId, tabId) {
  return waitFor(async () => {
    const active = (await tabs(browser, { windowId, active: true }))[0];
    return active?.id === tabId ? true : false;
  }, `Tab ${tabId} did not become active`);
}

function closeEvents(trace, tabId) {
  return trace.filter(
    (event) =>
      (event.type === "tabs.onRemoved" && event.tabId === tabId) ||
      event.type === "tabs.onActivated"
  );
}

function completeColdActiveCloseEvidence(trace, tabId, windowId) {
  const removal = trace.find(
    (event) =>
      event.type === "tabs.onRemoved" &&
      event.tabId === tabId &&
      event.removeInfo?.windowId === windowId
  );
  const observation = trace.find(
    (event) =>
      event.type === "removal.observation" &&
      event.tabId === tabId &&
      event.windowId === windowId
  );
  const activation = trace.find(
    (event) => event.type === "tabs.onActivated" && event.info?.windowId === windowId
  );

  if (!removal || !observation || !activation) return null;
  return { removal, observation, activation };
}

async function waitObservation(browser, tabId) {
  return waitFor(async () => {
    const trace = await readTrace(browser);
    return trace.find(
      (event) => event.type === "removal.observation" && event.tabId === tabId
    )
      ? trace
      : false;
  }, `No removal observation for tab ${tabId}`, 7000);
}

async function waitColdActiveCloseEvidence(browser, tabId, windowId) {
  let lastTrace = [];
  try {
    return await waitFor(async () => {
      lastTrace = await readTrace(browser);
      return completeColdActiveCloseEvidence(lastTrace, tabId, windowId)
        ? lastTrace
        : false;
    }, `Incomplete cold active-close evidence for tab ${tabId}`, 7000);
  } catch (error) {
    throw new Error(
      `${error.message}\nCaptured trace:\n${JSON.stringify(lastTrace, null, 2)}`,
      { cause: error }
    );
  }
}

test("cold active-close evidence stays incomplete until matching activation is captured", () => {
  const tabId = 41;
  const windowId = 7;
  const incompleteTrace = [
    {
      type: "tabs.onRemoved",
      tabId,
      removeInfo: { windowId, isWindowClosing: false },
    },
    {
      type: "removal.observation",
      tabId,
      windowId,
      persistedActiveHint: tabId,
      liveActiveTabId: 42,
    },
  ];

  assert.equal(completeColdActiveCloseEvidence(incompleteTrace, tabId, windowId), null);

  const completeTrace = [
    ...incompleteTrace,
    { type: "tabs.onActivated", info: { tabId: 42, windowId } },
  ];
  assert.deepEqual(completeColdActiveCloseEvidence(completeTrace, tabId, windowId), {
    removal: incompleteTrace[0],
    observation: incompleteTrace[1],
    activation: completeTrace[2],
  });
});

test("cold active-close evidence exposes reordered activation for drift assertions", () => {
  const tabId = 51;
  const windowId = 8;
  const trace = [
    { type: "tabs.onActivated", info: { tabId: 52, windowId } },
    {
      type: "tabs.onRemoved",
      tabId,
      removeInfo: { windowId, isWindowClosing: false },
    },
    {
      type: "removal.observation",
      tabId,
      windowId,
      persistedActiveHint: tabId,
      liveActiveTabId: 52,
    },
  ];

  assert.ok(completeColdActiveCloseEvidence(trace, tabId, windowId));
  assert.equal(closeEvents(trace, tabId)[0].type, "tabs.onActivated");
});

test("characterize cold-wake close evidence", { timeout: 90000 }, async (t) => {
  const browser = await launchChromeWithExtension({
    extensionPath: OBSERVER_PATH,
    workerSuffix: WORKER_SUFFIX,
    profilePrefix: "zeutab-cold-event-",
  });
  t.after(() => browser.close());

  await t.test("cold active close: persisted prior-active hint survives while live state only sees replacement", async () => {
    const active = await createTarget(browser, "active");
    const priming = await createTarget(browser, "active-priming");

    // Force a real activation transition onto the tab that will be closed.
    // Target.createTarget may leave the new target already active, in which case
    // a redundant Target.activateTarget does not prove tabs.onActivated ran.
    await activateBrowserTarget(browser.port, priming.targetId);
    await waitActive(browser, priming.windowId, priming.tabId);
    await activateBrowserTarget(browser.port, active.targetId);
    await waitActive(browser, active.windowId, active.tabId);
    await flush(browser);
    assert.equal(await readActiveHint(browser, active.windowId), active.tabId);
    await clearTrace(browser);

    await waitFor(
      async () =>
        !(await getTargets(browser.port)).some(
          (target) =>
            target.type === "service_worker" && target.url.endsWith(WORKER_SUFFIX)
        ),
      "Cold-wake observer did not naturally become idle",
      45000
    );

    await closeBrowserTarget(browser.port, active.targetId);
    await browser.findWorker(5000);
    const trace = await waitColdActiveCloseEvidence(
      browser,
      active.tabId,
      active.windowId
    );
    const events = closeEvents(trace, active.tabId);
    assert.equal(events[0].type, "tabs.onRemoved");
    assert.equal(events[0].tabId, active.tabId);
    const activation = events.find((event) => event.type === "tabs.onActivated");
    assert.ok(activation);
    assert.equal(activation.info.windowId, active.windowId);

    const observation = trace.find(
      (event) => event.type === "removal.observation" && event.tabId === active.tabId
    );
    assert.equal(observation.persistedActiveHint, active.tabId);
    assert.notEqual(observation.liveActiveTabId, active.tabId);
    assert.equal(observation.liveActiveTabId, activation.info.tabId);
    console.log(`ZEUTAB_COLD_WAKE_ACTIVE ${JSON.stringify({ events, observation })}`);
    await closeBrowserTarget(browser.port, priming.targetId);
  });

  await t.test("background close: both persisted hint and live state identify the unchanged active tab", async () => {
    const background = await createTarget(browser, "background");
    const active = await createTarget(browser, "background-active");
    await activateBrowserTarget(browser.port, active.targetId);
    await waitActive(browser, active.windowId, active.tabId);
    await flush(browser);
    await clearTrace(browser);

    await closeBrowserTarget(browser.port, background.targetId);
    const trace = await waitObservation(browser, background.tabId);
    const observation = trace.find(
      (event) => event.type === "removal.observation" && event.tabId === background.tabId
    );
    assert.equal(observation.persistedActiveHint, active.tabId);
    assert.equal(observation.liveActiveTabId, active.tabId);
    assert.equal(
      closeEvents(trace, background.tabId).filter((event) => event.type === "tabs.onActivated").length,
      0
    );
    console.log(`ZEUTAB_BACKGROUND_CLOSE_EVIDENCE ${JSON.stringify(observation)}`);
    await closeBrowserTarget(browser.port, active.targetId);
  });

  await t.test("switch-then-close-old: activation is delivered before removal and the hint has advanced", async () => {
    const oldTab = await createTarget(browser, "switch-old");
    const newTab = await createTarget(browser, "switch-new");
    await activateBrowserTarget(browser.port, oldTab.targetId);
    await waitActive(browser, oldTab.windowId, oldTab.tabId);
    await flush(browser);
    await clearTrace(browser);

    const connection = await connectBrowser(browser.port);
    try {
      await connection.send("Target.activateTarget", { targetId: newTab.targetId });
      await connection.send("Target.closeTarget", { targetId: oldTab.targetId });
    } finally {
      connection.close();
    }

    const trace = await waitObservation(browser, oldTab.tabId);
    const events = closeEvents(trace, oldTab.tabId);
    assert.equal(events[0].type, "tabs.onActivated");
    assert.equal(events[0].info.tabId, newTab.tabId);
    assert.equal(events[1].type, "tabs.onRemoved");
    assert.equal(events[1].tabId, oldTab.tabId);
    const observation = trace.find(
      (event) => event.type === "removal.observation" && event.tabId === oldTab.tabId
    );
    assert.equal(observation.persistedActiveHint, newTab.tabId);
    assert.equal(observation.liveActiveTabId, newTab.tabId);
    console.log(`ZEUTAB_SWITCH_CLOSE_EVIDENCE ${JSON.stringify({ events, observation })}`);
    await closeBrowserTarget(browser.port, newTab.targetId);
  });
});
