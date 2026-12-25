/* global chrome */
// Test fixture only: simulate a redirecting extension with a hard six-tab cap.
const native = new Set(["chrome://newtab/", "chrome://new-tab-page/"]);
const seen = new Set();
let queue = Promise.resolve();
function redirect(tab) {
  if (tab.active || !Number.isInteger(tab.id) ||
      (!native.has(tab.url) && !native.has(tab.pendingUrl)) || seen.has(tab.id)) return;
  seen.add(tab.id);
  queue = queue.then(async () => {
    const { count = 0 } = await chrome.storage.session.get("count");
    if (count >= 6) return;
    await chrome.storage.session.set({ count: count + 1 });
    await chrome.tabs.update(tab.id, { url: chrome.runtime.getURL("redirected.html") });
  }).catch(() => {});
}
chrome.tabs.onCreated.addListener(redirect);
chrome.tabs.onUpdated.addListener((_id, _change, tab) => redirect(tab));

chrome.runtime.onInstalled.addListener(() => {});
