import { isAnchorTab, isCommittedAnchorTab, isNewTabUrl } from "./anchor.js";
import { isInteger } from "./constants.js";

const KEY = "freshAnchorTabIds";
type SessionStorage = Pick<typeof chrome.storage.session, "get" | "set" | "remove">;

export interface AnchorDisposition {
  removable: boolean;
  preferred: boolean;
}

/**
 * A New Tab URL alone is not proof that a tab can be closed. Remember
 * positively observed fresh births, invalidate the proof on any evidence
 * of navigation away, and never persist URLs or a navigation history.
 * Unknown/restored tabs are retained. Session state survives MV3 idle wake.
 */
export function createAnchorProvenance({
  storageSession = globalThis.chrome?.storage?.session,
  isActive = () => true,
}: { storageSession?: SessionStorage; isActive?: () => boolean } = {}) {
  const fresh = new Set<number>();
  const disqualified = new Set<number>();
  const touched = new Set<number>();
  const preferred = new Map<number, number>();
  let loaded = false;
  let healthy = true;
  const ready = (async () => {
    try {
      if (!isActive() || !storageSession) throw new Error("Unavailable");
      const values: unknown = (await storageSession.get(KEY))[KEY];
      if (!isActive()) return;
      if (values !== undefined) {
        if (!Array.isArray(values) || !values.every(isInteger)) throw new Error("Invalid provenance");
        for (const id of values) if (!touched.has(id)) fresh.add(id);
      }
    } catch {
      healthy = false;
      fresh.clear();
    } finally {
      loaded = true;
      touched.clear();
    }
  })();
  let writes = ready;

  function persist() {
    writes = writes.then(async () => {
      if (!isActive() || !healthy || !storageSession) return;
      try {
        await storageSession.set({ [KEY]: [...fresh] });
      } catch {
        // Never continue treating IDs as disposable after a failed write.
        healthy = false;
        fresh.clear();
        if (isActive()) await storageSession.remove(KEY).catch(() => undefined);
      }
    });
  }

  function rememberFresh(id: number) {
    if (!isActive() || !healthy || disqualified.has(id)) return;
    if (!loaded) touched.add(id);
    if (fresh.has(id)) return;
    fresh.add(id);
    persist();
  }

  function protect(id: number) {
    if (!isActive()) return;
    disqualified.add(id);
    const wasFresh = fresh.delete(id);
    if (!loaded) touched.add(id);
    if (wasFresh || !loaded) persist();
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
    return isActive() && loaded && healthy && fresh.has(id) && !disqualified.has(id);
  }

  function classify(tab: chrome.tabs.Tab): AnchorDisposition {
    observe(tab);
    const removable = isInteger(tab.id) && isFresh(tab.id);
    return {
      removable,
      preferred: !removable && isCommittedAnchorTab(tab) && preferred.get(tab.windowId) === tab.id,
    };
  }

  return Object.freeze({ ready, created, ownedCreated, updated, removed, classify, isFresh, drain: () => writes });
}

export type AnchorProvenance = ReturnType<typeof createAnchorProvenance>;
