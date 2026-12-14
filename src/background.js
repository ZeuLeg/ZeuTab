import { createChromeAdapter } from "./chrome-adapter.js";
import { createWindowControllerRuntime } from "./window-controller-runtime.js";
import { createWindowControllerSessionStore } from "./window-controller-session.js";

const adapter = createChromeAdapter();
const sessionStore = createWindowControllerSessionStore();
const runtime = createWindowControllerRuntime({ adapter, sessionStore });

// Manifest V3 wake correctness requires listener registration during the
// worker script's initial synchronous evaluation. WindowControllerRuntime is
// the single production event-routing and coordination path.
chrome.tabs.onRemoved.addListener((tabId, removeInfo) => {
  void runtime.handleRemoved(tabId, removeInfo);
});
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  runtime.handleUpdated(tabId, changeInfo, tab);
});
chrome.tabs.onCreated.addListener((tab) => {
  runtime.handleCreated(tab);
});
chrome.tabs.onMoved.addListener((tabId, moveInfo) => {
  runtime.handleMoved(tabId, moveInfo);
});
chrome.tabs.onDetached.addListener((tabId, detachInfo) => {
  runtime.handleDetached(tabId, detachInfo);
});
chrome.tabs.onAttached.addListener((tabId, attachInfo) => {
  runtime.handleAttached(tabId, attachInfo);
});
chrome.tabs.onActivated.addListener((activeInfo) => {
  runtime.handleActivated(activeInfo);
});
chrome.windows.onCreated.addListener((window) => {
  runtime.handleWindowCreated(window);
});
chrome.windows.onRemoved.addListener((windowId) => {
  runtime.handleWindowRemoved(windowId);
});

chrome.runtime.onStartup.addListener(() => {
  void runtime.bootstrapAllWindows();
});
chrome.runtime.onInstalled.addListener(() => {
  void runtime.bootstrapAllWindows();
});

// Rebuild controller state whenever MV3 starts the worker for any reason.
// The runtime coalesces concurrent bootstrap requests within one worker life.
void runtime.bootstrapAllWindows();
