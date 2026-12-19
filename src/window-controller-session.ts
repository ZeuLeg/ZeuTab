import { isInteger } from "./constants.js";

const windowStateKey = (windowId: number) => `windowState:${windowId}`;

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

  const chains = new Map<number, Promise<unknown>>();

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
      const stored = await withConsent(() => storageSession!.get(key));
      const activeTabId: unknown = (stored?.[key] as { activeTabId?: unknown } | undefined)?.activeTabId;
      return isInteger(activeTabId) ? activeTabId : null;
    });
  }

  function seedActiveTabHint(windowId: number, activeTabId: number | null) {
    if (!isInteger(activeTabId)) return Promise.resolve();
    return enqueue(windowId, async () => {
      const key = windowStateKey(windowId);
      const stored = await withConsent(() => storageSession!.get(key));
      if (isInteger((stored?.[key] as { activeTabId?: unknown } | undefined)?.activeTabId)) return;
      await withConsent(() => storageSession!.set({ [key]: { activeTabId } }));
    });
  }

  function writeActiveTabHint(windowId: number, activeTabId: number | null) {
    if (!isInteger(activeTabId)) return Promise.resolve();
    return enqueue(windowId, () =>
      storageSession!.set({
        [windowStateKey(windowId)]: { activeTabId },
      })
    );
  }

  function clearWindow(windowId: number) {
    return enqueue(windowId, () => storageSession!.remove(windowStateKey(windowId)));
  }

  return Object.freeze({
    readActiveTabHint,
    seedActiveTabHint,
    writeActiveTabHint,
    clearWindow,
    drain: () => Promise.allSettled([...chains.values()]).then(() => undefined),
  });
}

export type SessionStore = Omit<ReturnType<typeof createWindowControllerSessionStore>, "drain">;
