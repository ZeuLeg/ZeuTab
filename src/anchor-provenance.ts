import { isAnchorTab, isCommittedAnchorTab, isNewTabUrl } from "./anchor.js";
import { isInteger } from "./constants.js";

export interface AnchorDisposition {
  removable: boolean;
  preferred: boolean;
}

/**
 * A New Tab URL alone is not proof that a tab can be closed. Freshness is
 * evidence local to the currently active runtime, never persisted. A failed
 * storage invalidation or an unobserved navigation across worker/consent
 * boundaries must not allow an old ID to authorize a destructive mutation.
 */
export function createAnchorProvenance({
  isActive = () => true,
}: { isActive?: () => boolean } = {}) {
  const fresh = new Set<number>();
  const disqualified = new Set<number>();
  const preferred = new Map<number, number>();

  function rememberFresh(id: number) {
    if (!isActive() || disqualified.has(id)) return;
    fresh.add(id);
  }

  function protect(id: number) {
    if (!isActive()) return;
    disqualified.add(id);
    fresh.delete(id);
  }

  function observe(tab: chrome.tabs.Tab) {
    if (!isInteger(tab.id)) return;
    // A committed or pending non-NTP address invalidates freshness even
    // if the tab is already going back, or the navigation is cancelled.
    if ((tab.url && !isNewTabUrl(tab.url)) ||
        (tab.pendingUrl && !isNewTabUrl(tab.pendingUrl)) ||
        tab.pinned || (typeof tab.groupId === "number" && tab.groupId !== -1)) {
      protect(tab.id);
    }
  }

  function created(tab: chrome.tabs.Tab) {
    if (!isInteger(tab.id)) return;
    observe(tab);
    // Do not infer an empty history from an already committed NTP.
    // Only a newly observed, uncommitted NTP birth qualifies here.
    if (tab.url === "" && isNewTabUrl(tab.pendingUrl) && isAnchorTab(tab)) {
      rememberFresh(tab.id);
    }
  }

  function ownedCreated(tab: chrome.tabs.Tab) {
    if (!isInteger(tab.id)) return;
    observe(tab);
    // The adapter itself requested a new native NTP, not a restored/cloned tab.
    rememberFresh(tab.id);
  }

  function updated(tab: chrome.tabs.Tab, changeInfo: chrome.tabs.OnUpdatedInfo) {
    observe(tab);
    if (!isInteger(tab.id)) return;
    // Prefer the user's current returning tab, not an older idle anchor.
    if (tab.active && isNewTabUrl(changeInfo.url) && isCommittedAnchorTab(tab)) {
      preferred.set(tab.windowId, tab.id);
    }
    if (!isAnchorTab(tab) && preferred.get(tab.windowId) === tab.id) {
      preferred.delete(tab.windowId);
    }
  }

  function removed(id: number) {
    protect(id);
    for (const [windowId, tabId] of preferred) if (tabId === id) preferred.delete(windowId);
  }

  function isFresh(id: number) {
    return isActive() && fresh.has(id) && !disqualified.has(id);
  }

  function classify(tab: chrome.tabs.Tab): AnchorDisposition {
    observe(tab);
    const removable = isInteger(tab.id) && isFresh(tab.id);
    return {
      removable,
      preferred: !removable && isCommittedAnchorTab(tab) && preferred.get(tab.windowId) === tab.id,
    };
  }

  return Object.freeze({ created, ownedCreated, updated, removed, classify, isFresh });
}

export type AnchorProvenance = ReturnType<typeof createAnchorProvenance>;
