/* global chrome */

const TRACE_PREFIX = "zeutab-cold-trace:";
const ACTIVE_PREFIX = "zeutab-cold-active:";
const workerInstanceId = `${Date.now()}-${Math.random()}`;
let sequence = 0;
let chain = Promise.resolve();
let chainError;

function enqueue(operation) {
  chain = chain.then(operation).catch((error) => {
    chainError = error;
  });
  return chain;
}

function makeEvent(type, fields = {}) {
  return {
    workerInstanceId,
    sequence: ++sequence,
    type,
    wallTimeMs: Date.now(),
    ...fields,
  };
}

function writeEvent(event) {
  return chrome.storage.session.set({
    [`${TRACE_PREFIX}${workerInstanceId}:${event.sequence}`]: event,
  });
}

function trace(type, fields = {}) {
  const event = makeEvent(type, fields);
  return enqueue(() => writeEvent(event));
}

async function flush() {
  await chain;
  if (!chainError) return;
  const error = chainError;
  chainError = undefined;
  throw error;
}

async function clearTrace() {
  await flush();
  const stored = await chrome.storage.session.get(null);
  const traceKeys = Object.keys(stored).filter((key) => key.startsWith(TRACE_PREFIX));
  if (traceKeys.length > 0) await chrome.storage.session.remove(traceKeys);
}

globalThis.__zeutabColdWakeObserver = { flush, clearTrace };

chrome.tabs.onActivated.addListener((info) => {
  const event = makeEvent("tabs.onActivated", { info });
  enqueue(async () => {
    await chrome.storage.session.set({
      [`${ACTIVE_PREFIX}${info.windowId}`]: info.tabId,
    });
    await writeEvent(event);
  });
});

chrome.tabs.onRemoved.addListener((tabId, removeInfo) => {
  trace("tabs.onRemoved", { tabId, removeInfo });
  enqueue(async () => {
    const key = `${ACTIVE_PREFIX}${removeInfo.windowId}`;
    const stored = await chrome.storage.session.get(key);
    const activeTabs = removeInfo.isWindowClosing
      ? []
      : await chrome.tabs.query({ windowId: removeInfo.windowId, active: true });
    const event = makeEvent("removal.observation", {
      tabId,
      windowId: removeInfo.windowId,
      persistedActiveHint: stored?.[key] ?? null,
      liveActiveTabId: activeTabs[0]?.id ?? null,
    });
    await writeEvent(event);
  });
});

trace("worker.started");
