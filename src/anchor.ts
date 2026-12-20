import {
  CHROME_NEWTAB_INTERNAL_URL,
  CHROME_NEWTAB_URL,
} from "./constants.js";

const NEW_TAB_URLS = new Set<string>([
  CHROME_NEWTAB_URL,
  CHROME_NEWTAB_INTERNAL_URL,
]);

export function isNewTabUrl(url: string | undefined) {
  return Boolean(url && NEW_TAB_URLS.has(url));
}

type AnchorCandidate = Pick<chrome.tabs.Tab, "url" | "pendingUrl" | "pinned" | "groupId">;

// Pinned and grouped tabs reflect an explicit user organization choice.
// Never treat them as disposable anchors, even if they show Chrome's New Tab.
// Chrome's TAB_GROUP_ID_NONE is -1; use the Tab metadata directly so no
// tabGroups permission is necessary.
// A tab is an "anchor" while it shows (or is loading) Chrome's New Tab page.
// Chrome may expose the public chrome://newtab/ alias or its internal
// chrome://new-tab-page/ URL depending on browser/version/state.
// A non-New-Tab pendingUrl means the tab is committing a navigation away,
// so it no longer counts until that navigation is cancelled.
export function isAnchorTab(tab: AnchorCandidate) {
  if (tab.pinned || (typeof tab.groupId === "number" && tab.groupId !== -1)) {
    return false;
  }

  if (tab.pendingUrl && !isNewTabUrl(tab.pendingUrl)) {
    return false;
  }

  return isNewTabUrl(tab.url) || isNewTabUrl(tab.pendingUrl);
}

// A pending New Tab navigation helps reconciliation, but isn't enough evidence
// to close a tab. Require the committed page to be a New Tab as well.
export function isCommittedAnchorTab(tab: AnchorCandidate) {
  return isNewTabUrl(tab.url) && isAnchorTab(tab);
}
