import {
  CHROME_NEWTAB_INTERNAL_URL,
  CHROME_NEWTAB_URL,
} from "./constants.js";

const NEW_TAB_URLS = new Set<string>([
  CHROME_NEWTAB_URL,
  CHROME_NEWTAB_INTERNAL_URL,
]);

function isNewTabUrl(url: string | undefined) {
  return Boolean(url && NEW_TAB_URLS.has(url));
}

// A tab is an "anchor" while it shows (or is loading) Chrome's New Tab page.
// Chrome may expose the public chrome://newtab/ alias or its internal
// chrome://new-tab-page/ URL depending on browser/version/state.
// A non-New-Tab pendingUrl means the tab is committing a navigation away,
// so it no longer counts until that navigation is cancelled.
export function isAnchorTab(tab: Pick<chrome.tabs.Tab, "url" | "pendingUrl">) {
  if (tab.pendingUrl && !isNewTabUrl(tab.pendingUrl)) {
    return false;
  }

  return isNewTabUrl(tab.url) || isNewTabUrl(tab.pendingUrl);
}

// A pending New Tab navigation helps reconciliation, but isn't enough evidence
// to close a tab. Require the committed page to be a New Tab as well.
export function isCommittedAnchorTab(tab: Pick<chrome.tabs.Tab, "url" | "pendingUrl">) {
  return isNewTabUrl(tab.url) && isAnchorTab(tab);
}
