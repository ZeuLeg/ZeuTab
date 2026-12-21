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

type UserOrganization = Pick<chrome.tabs.Tab, "pinned" | "groupId" | "splitViewId">;
type AnchorCandidate = UserOrganization & Pick<chrome.tabs.Tab, "url" | "pendingUrl">;

// User organization takes precedence over the New Tab URL.
// Both Chrome's group and split-view "none" IDs are -1. splitViewId is
// optional (Chrome 140+), so older supported versions need no newer API.
export function isUserOrganizedTab(tab: UserOrganization) {
  return tab.pinned ||
    (typeof tab.groupId === "number" && tab.groupId !== -1) ||
    (typeof tab.splitViewId === "number" && tab.splitViewId !== -1);
}

// A tab is an "anchor" while it shows (or is loading) Chrome's New Tab page.
// Chrome may expose the public chrome://newtab/ alias or its internal
// chrome://new-tab-page/ URL depending on browser/version/state.
// A non-New-Tab pendingUrl means the tab is committing a navigation away,
// so it no longer counts until that navigation is cancelled.
export function isAnchorTab(tab: AnchorCandidate) {
  if (isUserOrganizedTab(tab)) {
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
