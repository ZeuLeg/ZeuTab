/* global chrome */

const NEW_TAB_URLS = new Set(["chrome://newtab/", "chrome://new-tab-page/"]);
const TRACE_KEY = "sessionRestoreTrace";
const workerInstanceId = `${Date.now()}-${Math.random()}`;
let sequence = 0;
let writeChain = Promise.resolve();
let writeError;

function compactTab(tab) {
  const url = tab.url ?? "";
  const pendingUrl = tab.pendingUrl ?? "";
  return {
    id: tab.id,
    windowId: tab.windowId,
    index: tab.index,
    active: tab.active,
    pinned: tab.pinned,
    status: tab.status,
    url,
    pendingUrl,
    wouldMatchFreshRule: url === "" && NEW_TAB_URLS.has(pendingUrl),
  };
}

function record(type, fields = {}) {
  const entry = {
    workerInstanceId,
    sequence: ++sequence,
    type,
    wallTimeMs: Date.now(),
    ...fields,
  };
  writeChain = writeChain
    .then(async () => {
      const stored = await chrome.storage.local.get(TRACE_KEY);
      const list = Array.isArray(stored[TRACE_KEY]) ? stored[TRACE_KEY] : [];
      list.push(entry);
      await chrome.storage.local.set({ [TRACE_KEY]: list });
    })
    .catch((error) => {
      writeError = error;
    });
}

async function flush() {
  await writeChain;
  if (!writeError) return;
  const error = writeError;
  writeError = undefined;
  throw error;
}

async function readTrace() {
  await flush();
  const stored = await chrome.storage.local.get(TRACE_KEY);
  return Array.isArray(stored[TRACE_KEY]) ? stored[TRACE_KEY] : [];
}

async function clearTrace() {
  await flush();
  await chrome.storage.local.remove(TRACE_KEY);
}

globalThis.__zeutabSessionObserver = { flush, readTrace, clearTrace };

chrome.runtime.onStartup.addListener(() => record("runtime.onStartup"));
chrome.runtime.onInstalled.addListener((details) =>
  record("runtime.onInstalled", { reason: details.reason })
);
chrome.windows.onCreated.addListener((window) =>
  record("windows.onCreated", {
    window: { id: window.id, type: window.type, focused: window.focused },
  })
);
chrome.tabs.onCreated.addListener((tab) =>
  record("tabs.onCreated", { tab: compactTab(tab) })
);
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) =>
  record("tabs.onUpdated", {
    tabId,
    changeInfo: {
      status: changeInfo.status,
      url: changeInfo.url,
    },
    tab: compactTab(tab),
  })
);
chrome.tabs.onActivated.addListener((info) =>
  record("tabs.onActivated", { info })
);
chrome.tabs.onRemoved.addListener((tabId, removeInfo) =>
  record("tabs.onRemoved", { tabId, removeInfo })
);

record("worker.started");
