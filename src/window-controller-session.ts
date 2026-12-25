import { isInteger } from "./constants.js";

const windowStateKey = (windowId: number) => `windowState:${windowId}`;
const creationKey = (windowId: number) => `anchorCreation:${windowId}`;
const MAX_CONSECUTIVE_CREATIONS = 3;

interface CreationState {
  count: number;
  tabId: number | null;
  blocked: boolean;
  duplicateRemoval?: true;
}

function creationState(value: unknown): CreationState | undefined {
  const state = value as Partial<CreationState> | undefined;
  if (!state || !isInteger(state.count) || state.count < 1 ||
      state.count > MAX_CONSECUTIVE_CREATIONS ||
      (state.tabId !== null && !isInteger(state.tabId)) ||
      typeof state.blocked !== "boolean" ||
      (state.duplicateRemoval !== undefined && state.duplicateRemoval !== true)) return undefined;
  return { count: state.count, tabId: state.tabId, blocked: state.blocked,
    ...(state.duplicateRemoval ? { duplicateRemoval: true } : {}) };
}

/**
 * storage.session is a recovery hint only. Operations are serialized per
 * window so an onRemoved read queued before a later onActivated write observes
 * the pre-activation hint rather than racing the replacement activation.
 */
export function createWindowControllerSessionStore({
  storageSession = globalThis.chrome?.storage?.session,
  isActive = () => true,
}: { storageSession?: Pick<typeof chrome.storage.session, "get" | "set" | "remove">; isActive?: () => boolean } = {}) {
  if (!storageSession) {
    throw new TypeError("WindowController session store requires storage.session");
  }

  const storage = storageSession;
  const chains = new Map<number, Promise<unknown>>();
  const pendingActivations = new Map<number, Set<number>>();
  const closedWindows = new Set<number>();

  async function withConsent<T>(operation: () => Promise<T>): Promise<T> {
    if (!isActive()) throw new Error("ZeuTab inactive");
    const result = await operation();
    if (!isActive()) throw new Error("ZeuTab inactive");
    return result;
  }

  function enqueue<T>(windowId: number, operation: () => Promise<T>) {
    const previous = chains.get(windowId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => withConsent(operation));
    chains.set(windowId, next);
    const cleanup = () => {
      if (chains.get(windowId) === next) chains.delete(windowId);
    };
    void next.then(cleanup, cleanup);
    return next;
  }

  function readActiveTabHint(windowId: number) {
    return enqueue(windowId, async () => {
      const key = windowStateKey(windowId);
      const stored = await withConsent(() => storage.get(key));
      const activeTabId: unknown = (stored?.[key] as { activeTabId?: unknown } | undefined)?.activeTabId;
      return isInteger(activeTabId) ? activeTabId : null;
    });
  }

  function seedActiveTabHint(windowId: number, activeTabId: number | null) {
    if (!isInteger(activeTabId)) return Promise.resolve();
    return enqueue(windowId, async () => {
      const key = windowStateKey(windowId);
      const stored = await withConsent(() => storage.get(key));
      if (isInteger((stored?.[key] as { activeTabId?: unknown } | undefined)?.activeTabId)) return;
      await withConsent(() => storage.set({ [key]: { activeTabId } }));
    });
  }

  function writeActiveTabHint(windowId: number, activeTabId: number | null) {
    if (!isInteger(activeTabId)) return Promise.resolve();
    return enqueue(windowId, () =>
      storage.set({
        [windowStateKey(windowId)]: { activeTabId },
      })
    );
  }

  // Count consecutive owned creations whose previous candidate remains an
  // unorganized background tab without foreground interaction. A temporary
  // native-looking URL during an in-progress redirect must not refill the budget.
  // Reserve before the Chrome mutation so suspension cannot reset the budget.
  // Persist IDs and counts only, never tab URLs or destructive freshness.
  function reserveAnchorCreation(windowId: number, backgroundCandidateIds: readonly number[]) {
    return enqueue(windowId, async () => {
      if (closedWindows.has(windowId)) return false;
      const key = creationKey(windowId);
      const stored = await withConsent(() => storage.get(key));
      const previous = creationState(stored[key]);
      if (previous?.blocked) return false;
      const count = previous && (previous.tabId === null || previous.duplicateRemoval || backgroundCandidateIds.includes(previous.tabId))
        ? previous.count : 0;
      if (count >= MAX_CONSECUTIVE_CREATIONS) {
        await withConsent(() => storage.set({ [key]: { ...previous, count, blocked: true } }));
        return false;
      }
      await withConsent(() => storage.set({
        [key]: { count: count + 1, tabId: null, blocked: false },
      }));
      pendingActivations.set(windowId, new Set());
      return true;
    });
  }

  function finishAnchorCreation(windowId: number, tabId: number) {
    return enqueue(windowId, async () => {
      const key = creationKey(windowId);
      const stored = await withConsent(() => storage.get(key));
      const state = creationState(stored[key]);
      const activated = pendingActivations.get(windowId)?.has(tabId);
      pendingActivations.delete(windowId);
      if (!state || state.blocked || state.tabId !== null) return;
      if (activated) await withConsent(() => storage.remove(key));
      else await withConsent(() => storage.set({ [key]: { ...state, tabId } }));
    });
  }

  // A documented drag lock is not a successful tab creation. The reserved
  // attempt can be returned to the budget without forgetting previous ones.
  function cancelAnchorCreation(windowId: number) {
    return enqueue(windowId, async () => {
      const key = creationKey(windowId);
      const stored = await withConsent(() => storage.get(key));
      const state = creationState(stored[key]);
      pendingActivations.delete(windowId);
      if (!state || state.blocked || state.tabId !== null) return;
      if (state.count === 1) await withConsent(() => storage.remove(key));
      else await withConsent(() => storage.set({ [key]: { ...state, count: state.count - 1 } }));
    });
  }

  // A duplicate closed by our own reconciliation is not user interaction.
  // Mark only the currently tracked owned tab, before issuing the mutation.
  // This is safety-budget evidence, never permission to close a tab.
  function markAnchorDuplicateRemoval(windowId: number, tabIds: readonly number[]) {
    return enqueue(windowId, async () => {
      const key = creationKey(windowId);
      const stored = await withConsent(() => storage.get(key));
      const state = creationState(stored[key]);
      if (!state || state.tabId === null || !tabIds.includes(state.tabId) ||
          state.duplicateRemoval) return null;
      await withConsent(() => storage.set({ [key]: { ...state, duplicateRemoval: true } }));
      return state.tabId;
    });
  }

  function cancelAnchorDuplicateRemoval(windowId: number, tabId: number) {
    return enqueue(windowId, async () => {
      const key = creationKey(windowId);
      const stored = await withConsent(() => storage.get(key));
      const state = creationState(stored[key]);
      if (state?.tabId !== tabId || !state.duplicateRemoval) return;
      await withConsent(() => storage.set({ [key]: {
        count: state.count, tabId: state.tabId, blocked: state.blocked,
      } }));
    });
  }

  function noteAnchorInteraction(
    windowId: number,
    tabId: number,
    nativeRecovery = false,
    validateNative: () => Promise<boolean> = async () => false,
  ) {
    return enqueue(windowId, async () => {
      const key = creationKey(windowId);
      const stored = await withConsent(() => storage.get(key));
      const state = creationState(stored[key]);
      // A delayed native-looking event may be stale even before the latch
      // is set. Require a current committed foreground NTP before clearing
      // any existing creation streak or attributing interaction to it.
      if (nativeRecovery && state && !await withConsent(validateNative)) return;
      // The Chrome creation callback can arrive after onActivated. Preserve
      // only a small transient set while the create result's ID is unknown.
      const pending = pendingActivations.get(windowId);
      if (pending && pending.size < 16) pending.add(tabId);
      // Once blocked, unrelated activations or redirect events must not retry.
      // A foreground, committed native NTP is meaningful recovery evidence.
      if (state && (nativeRecovery || (!state.blocked && state.tabId === tabId))) {
        pendingActivations.delete(windowId);
        await withConsent(() => storage.remove(key));
      }
    });
  }

  function clearWindow(windowId: number) {
    closedWindows.add(windowId);
    pendingActivations.delete(windowId);
    return enqueue(windowId, async () => {
      await withConsent(() => storage.remove(windowStateKey(windowId)));
      await withConsent(() => storage.remove(creationKey(windowId)));
    });
  }

  return Object.freeze({
    readActiveTabHint,
    seedActiveTabHint,
    writeActiveTabHint,
    clearWindow,
    reserveAnchorCreation,
    finishAnchorCreation,
    cancelAnchorCreation,
    markAnchorDuplicateRemoval,
    cancelAnchorDuplicateRemoval,
    noteAnchorInteraction,
    drain: () => Promise.allSettled([...chains.values()]).then(() => undefined),
  });
}

export type SessionStore = Omit<ReturnType<typeof createWindowControllerSessionStore>, "drain">;
