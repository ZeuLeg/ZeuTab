const windowStateKey = (windowId) => `windowState:${windowId}`;

/**
 * storage.session is a recovery hint only. Operations are serialized per
 * window so an onRemoved read queued before a later onActivated write observes
 * the pre-activation hint rather than racing the replacement activation.
 */
export function createWindowControllerSessionStore({
  storageSession = globalThis.chrome?.storage?.session,
} = {}) {
  if (!storageSession) {
    throw new TypeError("WindowController session store requires storage.session");
  }

  const chains = new Map();

  function enqueue(windowId, operation) {
    const previous = chains.get(windowId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(operation);
    chains.set(windowId, next);
    const cleanup = () => {
      if (chains.get(windowId) === next) chains.delete(windowId);
    };
    void next.then(cleanup, cleanup);
    return next;
  }

  function readActiveTabHint(windowId) {
    return enqueue(windowId, async () => {
      const key = windowStateKey(windowId);
      const stored = await storageSession.get(key);
      const activeTabId = stored?.[key]?.activeTabId;
      return Number.isInteger(activeTabId) ? activeTabId : null;
    });
  }

  function seedActiveTabHint(windowId, activeTabId) {
    if (!Number.isInteger(activeTabId)) return Promise.resolve();
    return enqueue(windowId, async () => {
      const key = windowStateKey(windowId);
      const stored = await storageSession.get(key);
      if (Number.isInteger(stored?.[key]?.activeTabId)) return;
      await storageSession.set({ [key]: { activeTabId } });
    });
  }

  function writeActiveTabHint(windowId, activeTabId) {
    if (!Number.isInteger(activeTabId)) return Promise.resolve();
    return enqueue(windowId, () =>
      storageSession.set({
        [windowStateKey(windowId)]: { activeTabId },
      })
    );
  }

  function clearWindow(windowId) {
    return enqueue(windowId, () => storageSession.remove(windowStateKey(windowId)));
  }

  return Object.freeze({
    readActiveTabHint,
    seedActiveTabHint,
    writeActiveTabHint,
    clearWindow,
  });
}
