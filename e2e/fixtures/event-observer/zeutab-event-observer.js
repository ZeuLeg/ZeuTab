/* global chrome */

const TRACE_PREFIX = "zeutab-event:";
const workerInstanceId = `${Date.now()}-${Math.random()}`;
let sequence = 0;
let writeChain = Promise.resolve();
let writeError;

function compactTab(tab) {
  return {
    id: tab.id,
    windowId: tab.windowId,
    index: tab.index,
    active: tab.active,
    pinned: tab.pinned,
    status: tab.status,
    url: tab.url,
    pendingUrl: tab.pendingUrl,
  };
}

function queueWrite(key, event) {
  writeChain = writeChain
    .then(() => chrome.storage.session.set({ [key]: event }))
    .catch((error) => {
      writeError = error;
    });
}

async function flushWrites() {
  await writeChain;
  if (!writeError) return;
  const error = writeError;
  writeError = undefined;
  throw error;
}

globalThis.__zeutabEventObserver = { flush: flushWrites };

function record(type, fields = {}) {
  const currentSequence = ++sequence;
  const event = {
    workerInstanceId,
    sequence: currentSequence,
    type,
    wallTimeMs: Date.now(),
    ...fields,
  };
  queueWrite(`${TRACE_PREFIX}${workerInstanceId}:${currentSequence}`, event);
}

chrome.tabs.onActivated.addListener((info) => record("tabs.onActivated", { info }));
chrome.tabs.onRemoved.addListener((tabId, removeInfo) =>
  record("tabs.onRemoved", { tabId, removeInfo })
);
chrome.tabs.onCreated.addListener((tab) =>
  record("tabs.onCreated", { tab: compactTab(tab) })
);
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) =>
  record("tabs.onUpdated", { tabId, changeInfo, tab: compactTab(tab) })
);
chrome.tabs.onMoved.addListener((tabId, moveInfo) =>
  record("tabs.onMoved", { tabId, moveInfo })
);
chrome.tabs.onDetached.addListener((tabId, detachInfo) =>
  record("tabs.onDetached", { tabId, detachInfo })
);
chrome.tabs.onAttached.addListener((tabId, attachInfo) =>
  record("tabs.onAttached", { tabId, attachInfo })
);
chrome.windows.onCreated.addListener((window) =>
  record("windows.onCreated", {
    window: { id: window.id, type: window.type, focused: window.focused },
  })
);
chrome.windows.onRemoved.addListener((windowId) =>
  record("windows.onRemoved", { windowId })
);
chrome.windows.onFocusChanged.addListener((windowId) =>
  record("windows.onFocusChanged", { windowId })
);
chrome.runtime.onStartup.addListener(() => record("runtime.onStartup"));
chrome.runtime.onInstalled.addListener((details) =>
  record("runtime.onInstalled", { reason: details.reason })
);

record("worker.started");
