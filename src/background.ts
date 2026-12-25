import { createAnchorProvenance } from "./anchor-provenance.js";
import { createChromeAdapter } from "./chrome-adapter.js";
import { createWindowControllerRuntime } from "./window-controller-runtime.js";
import { createWindowControllerSessionStore } from "./window-controller-session.js";
import { CONSENT_KEY, ONBOARDING_KEY, createConsentGate, hasConsent } from "./consent.js";

// No tab APIs are needed for the toolbar status. Serialize updates so a slow
// Chrome action call from an old consent generation cannot leave a stale badge.
let actionUpdates = Promise.resolve();
function updateAction(active: boolean) {
  actionUpdates = actionUpdates.then(async () => {
    const results = await Promise.allSettled([
      chrome.action.setBadgeBackgroundColor({ color: "#64748b" }),
      chrome.action.setBadgeText({ text: active ? "" : "OFF" }),
      chrome.action.setTitle({ title: chrome.i18n.getMessage(active ? "actionEnabled" : "actionDisabled") }),
    ]);
    if (results.some(result => result.status === "rejected")) throw new Error("ZeuTab action update failed");
  }).catch(() => console.warn("ZeuTab action status operation failed"));
}

const gate = createConsentGate({
  load: async () => (await chrome.storage.local.get(CONSENT_KEY))[CONSENT_KEY],
  start(isActive) {
    const provenance = createAnchorProvenance({ isActive });
    const sessionStore = createWindowControllerSessionStore({ isActive });
    const adapter = createChromeAdapter({ isActive, provenance, sessionStore });
    const runtime = createWindowControllerRuntime({ adapter, sessionStore, provenance });
    void runtime.bootstrapAllWindows();
    return {
      runtime,
      stop() {
        runtime.dispose();
        return sessionStore.drain();
      },
    };
  },
  clearSession: () => chrome.storage.session.clear(),
  onError: () => console.warn("ZeuTab consent state operation failed"),
  onState: updateAction,
});

// MV3 listeners must be registered synchronously on every worker start.
// Event payloads are not inspected or forwarded until consent is established.
chrome.tabs.onRemoved.addListener((tabId, removeInfo) => {
  gate.route((runtime) => void runtime.handleRemoved(tabId, removeInfo));
});
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  gate.route((runtime) => runtime.handleUpdated(tabId, changeInfo, tab));
});
chrome.tabs.onCreated.addListener((tab) => {
  gate.route((runtime) => runtime.handleCreated(tab));
});
chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
  gate.route((runtime) => runtime.handleReplaced(addedTabId, removedTabId));
});
chrome.tabs.onMoved.addListener((tabId, moveInfo) => {
  gate.route((runtime) => runtime.handleMoved(tabId, moveInfo));
});
chrome.tabs.onDetached.addListener((tabId, detachInfo) => {
  gate.route((runtime) => runtime.handleDetached(tabId, detachInfo));
});
chrome.tabs.onAttached.addListener((tabId, attachInfo) => {
  gate.route((runtime) => runtime.handleAttached(tabId, attachInfo));
});
chrome.tabs.onActivated.addListener((activeInfo) => {
  gate.route((runtime) => runtime.handleActivated(activeInfo));
});
chrome.windows.onCreated.addListener((window) => {
  gate.route((runtime) => runtime.handleWindowCreated(window));
}, { windowTypes: ["normal"] });
chrome.windows.onRemoved.addListener((windowId) => {
  gate.route((runtime) => runtime.handleWindowRemoved(windowId));
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && Object.hasOwn(changes, CONSENT_KEY)) {
    gate.change(changes[CONSENT_KEY]?.newValue);
  }
});
chrome.runtime.onStartup.addListener(() => {
  gate.route((runtime) => void runtime.bootstrapAllWindows());
});
chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason !== "install" && reason !== "update") return;
  void chrome.storage.local.get([CONSENT_KEY, ONBOARDING_KEY]).then(async (stored) => {
    if (!hasConsent(stored[CONSENT_KEY]) && stored[ONBOARDING_KEY] !== true) {
      await chrome.runtime.openOptionsPage();
      await chrome.storage.local.set({ [ONBOARDING_KEY]: true });
    }
  }).catch(() => console.warn("ZeuTab could not open consent settings"));
});
chrome.action.onClicked.addListener(() => {
  void chrome.runtime.openOptionsPage().catch(() => console.warn("ZeuTab could not open consent settings"));
});

void gate.initialize();
