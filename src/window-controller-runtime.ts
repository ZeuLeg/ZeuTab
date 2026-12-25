import { isAnchorTab, isCommittedAnchorTab, isNewTabUrl } from "./anchor.js";
import type { AnchorProvenance } from "./anchor-provenance.js";
import { NORMAL_WINDOW_TYPE, isInteger } from "./constants.js";
import type { ChromeAdapter, WindowBootstrap } from "./chrome-adapter.js";
import type { SessionStore } from "./window-controller-session.js";
import type { Schedule } from "./window-controller-effects.js";
import { MutationOutcomeKind } from "./tab-mutation-policy.js";
import { createWindowController } from "./window-controller.js";
import {
  ControllerEventKind,
  ControllerPhase,
  type ControllerEvent,
} from "./window-controller-contract.js";

type Logger = Pick<Console, "warn">;
interface RuntimeOptions {
  adapter: ChromeAdapter;
  sessionStore: SessionStore;
  provenance?: AnchorProvenance;
  logger?: Logger;
  schedule?: Schedule;
}
interface WindowRecord {
  controller: ReturnType<typeof createWindowController>;
  verified: boolean;
  validationToken: object | null;
  validationPromise: Promise<boolean> | null;
  bootstrapBackgroundTabIds: Set<number>;
}
interface PendingMove { windowId: number; sourceRecord: WindowRecord }

// Browser/adapter errors may contain unexpected user-controlled details.
// Keep diagnostics local and log only the operation and a fixed failure label.
const REJECTED_OPERATION = "operation rejected";
const BOOTSTRAP_RETRY_DELAY_MS = 100;
const MAX_AUTOMATIC_BOOTSTRAP_RETRIES = 2;

// An allowlist, not a denylist: unfamiliar or mixed Chrome update payloads
// still reconcile. These fields do not change tab placement or navigation.
const NON_STRUCTURAL_UPDATE_KEYS = new Set([
  "title", "favIconUrl", "audible", "mutedInfo", "autoDiscardable",
]);

function isMetadataOnlyUpdate(changeInfo: chrome.tabs.OnUpdatedInfo) {
  const keys = Object.keys(changeInfo);
  return keys.length > 0 && keys.every(key => NON_STRUCTURAL_UPDATE_KEYS.has(key));
}

function ignorePromise(promise: Promise<unknown>, logger: Logger, message: string) {
  void promise.catch(() => logger.warn(message, REJECTED_OPERATION));
}

export function createWindowControllerRuntime({
  adapter,
  sessionStore,
  provenance,
  logger = console,
  schedule,
}: RuntimeOptions) {
  if (!adapter || typeof adapter !== "object") {
    throw new TypeError("WindowController runtime requires an adapter");
  }
  for (const method of ["readNormalWindowBootstraps", "readWindowBootstrap"] as const) {
    if (typeof adapter[method] !== "function") {
      throw new TypeError(`WindowController runtime adapter is missing ${method}()`);
    }
  }
  for (const method of [
    "readActiveTabHint",
    "seedActiveTabHint",
    "writeActiveTabHint",
    "clearWindow",
  ] as const) {
    if (typeof sessionStore?.[method] !== "function") {
      throw new TypeError(`WindowController runtime session store is missing ${method}()`);
    }
  }

  const records = new Map<number, WindowRecord>();
  // A detach can be delivered while Chrome still forbids tab edits during
  // dragging. Complete source-window cleanup only after its matching attach.
  const pendingMovedTabSources = new Map<number, PendingMove>();
  // Tab IDs are session-unique. Replaced identities cannot produce a second
  // active-close intent, even if an old notification arrives afterwards.
  const replacedTabIds = new Set<number>();
  const pendingReplacementLookups = new Set<number>();
  // Chrome documents window ids as unique for the browser session. Once an
  // onRemoved id is observed, later queued work for that id is stale within
  // this worker lifetime and must not recreate controller/session state.
  const removedWindowIds = new Set<number>();
  // Worker-local cache of window IDs observed with a non-normal WindowType
  // (for example popup/app/devtools). Chrome documents Window.id session
  // uniqueness, though not an explicit Window.type immutability contract;
  // this cache is cleared on removal, disposal, and worker restart.
  const nonNormalWindowIds = new Set<number>();
  let bootstrapPromise: Promise<void> | null = null;
  let bootstrapCompleted = false;
  let bootstrapRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let bootstrapRetryCount = 0;
  let disposed = false;

  function createRecord(windowId: number) {
    const controller = createWindowController({
      windowId,
      adapter,
      ...(schedule ? { schedule } : {}),
    });
    const record: WindowRecord = {
      controller,
      verified: false,
      validationToken: null,
      validationPromise: null,
      bootstrapBackgroundTabIds: new Set(),
    };
    records.set(windowId, record);
    return record;
  }

  function getOrCreateRecord(windowId: number) {
    if (
      disposed ||
      !isInteger(windowId) ||
      removedWindowIds.has(windowId) ||
      nonNormalWindowIds.has(windowId)
    ) {
      return null;
    }
    return records.get(windowId) ?? createRecord(windowId);
  }

  function discardRecord(windowId: number, record: WindowRecord) {
    if (records.get(windowId) !== record) return;
    record.controller.dispatch({ kind: ControllerEventKind.WINDOW_REMOVED });
    records.delete(windowId);
    record.validationToken = null;
    record.validationPromise = null;
  }

  function seedVerifiedRecord(windowId: number, record: WindowRecord, bootstrap: WindowBootstrap, observedRevision: number) {
    if (records.get(windowId) !== record || record.verified) return false;
    const windowType = bootstrap?.snapshot?.windowType;
    if (
      windowType !== NORMAL_WINDOW_TYPE ||
      !isInteger(bootstrap?.activeTabId)
    ) {
      if (windowType !== NORMAL_WINDOW_TYPE) {
        if (typeof windowType === "string" && windowType.length > 0) {
          nonNormalWindowIds.add(windowId);
        }
        discardRecord(windowId, record);
      }
      return false;
    }

    // Only fresh bootstrap observations can prove that a later removal was
    // of a tab already present alongside a different active tab. Preserve
    // that evidence just until newer activation or detach events supersede it.
    const state = record.controller.getState();
    if (
      state.eventRevision === observedRevision &&
      state.activationRevision === 0 &&
      Array.isArray(bootstrap.snapshot.tabs)
    ) {
      for (const tab of bootstrap.snapshot.tabs) {
        if (isInteger(tab.id) && tab.id !== bootstrap.activeTabId) {
          record.bootstrapBackgroundTabIds.add(tab.id);
        }
      }
    }
    record.verified = true;
    record.validationToken = null;
    record.controller.dispatch({
      kind: ControllerEventKind.BOOTSTRAP_SEEDED,
      observedRevision,
      activeTabId: bootstrap.activeTabId,
      anchorTabId: null,
    });
    ignorePromise(
      sessionStore.seedActiveTabHint(windowId, bootstrap.activeTabId),
      logger,
      "ZeuTab session seed failed:"
    );
    return true;
  }

  function ensureWindowValidated(windowId: number, record = getOrCreateRecord(windowId)) {
    if (!record || record.verified) return Promise.resolve(record?.verified ?? false);
    if (record.validationPromise) return record.validationPromise;

    const observedRevision = record.controller.getState().eventRevision;
    const token = {};
    record.validationToken = token;
    const validationPromise = Promise.resolve(adapter.readWindowBootstrap(windowId))
      .then((result) => {
        if (
          records.get(windowId) !== record ||
          record.validationToken !== token ||
          record.verified
        ) {
          return record.verified;
        }
        if (result?.kind === MutationOutcomeKind.WINDOW_GONE) {
          discardRecord(windowId, record);
          return false;
        }
        if (result?.kind !== MutationOutcomeKind.SUCCESS) {
          logger.warn("ZeuTab window bootstrap failed:", windowId, result?.kind);
          return false;
        }
        return seedVerifiedRecord(windowId, record, result, observedRevision);
      })
      .catch(() => {
        if (records.get(windowId) === record) {
          logger.warn("ZeuTab window bootstrap failed:", REJECTED_OPERATION);
        }
        return false;
      })
      .finally(() => {
        if (records.get(windowId) === record && record.validationToken === token) {
          record.validationToken = null;
          record.validationPromise = null;
        }
      });
    record.validationPromise = validationPromise;
    return validationPromise;
  }

  function route(windowId: number, event: ControllerEvent, { validate = true } = {}) {
    const record = getOrCreateRecord(windowId);
    if (!record) return null;
    const result = record.controller.dispatch(event);
    if (validate && !record.verified) void ensureWindowValidated(windowId, record);
    return result;
  }

  function cancelBootstrapRetry() {
    if (bootstrapRetryTimer !== null) clearTimeout(bootstrapRetryTimer);
    bootstrapRetryTimer = null;
  }

  function scheduleBootstrapRetry() {
    if (disposed || bootstrapCompleted || bootstrapRetryTimer !== null ||
        bootstrapRetryCount >= MAX_AUTOMATIC_BOOTSTRAP_RETRIES) return;
    bootstrapRetryTimer = setTimeout(() => {
      bootstrapRetryTimer = null;
      bootstrapRetryCount += 1;
      void bootstrapAllWindows();
    }, BOOTSTRAP_RETRY_DELAY_MS);
  }

  function bootstrapAllWindows() {
    if (disposed || bootstrapCompleted) return Promise.resolve();
    if (bootstrapPromise) return bootstrapPromise;
    cancelBootstrapRetry();

    const observedRevisions = new Map(
      [...records].map(([windowId, record]) => [
        windowId,
        record.controller.getState().eventRevision,
      ])
    );

    bootstrapPromise = Promise.resolve(adapter.readNormalWindowBootstraps())
      .then((result) => {
        if (result?.kind !== MutationOutcomeKind.SUCCESS) {
          logger.warn("ZeuTab global bootstrap failed:", result?.kind);
          return;
        }
        if (!Array.isArray(result.windowBootstraps)) {
          logger.warn("ZeuTab global bootstrap failed: malformed result");
          return;
        }

        let malformedEntry = result.incomplete === true;
        for (const bootstrap of result.windowBootstraps) {
          const { windowId } = bootstrap ?? {};
          if (
            !isInteger(windowId) ||
            !isInteger(bootstrap?.activeTabId) ||
            bootstrap?.snapshot?.windowType !== NORMAL_WINDOW_TYPE
          ) {
            malformedEntry = true;
            continue;
          }
          const record = getOrCreateRecord(windowId);
          if (!record) continue;
          const observedRevision = observedRevisions.get(windowId) ?? 0;
          seedVerifiedRecord(windowId, record, bootstrap, observedRevision);
        }
        if (malformedEntry) {
          logger.warn("ZeuTab global bootstrap failed: malformed entry");
          return;
        }
        bootstrapCompleted = true;
      })
      .catch(() => {
        logger.warn("ZeuTab global bootstrap failed:", REJECTED_OPERATION);
      })
      .finally(() => {
        bootstrapPromise = null;
        scheduleBootstrapRetry();
      });

    return bootstrapPromise;
  }

  function handleActivated(activeInfo: chrome.tabs.OnActivatedInfo) {
    if (!isInteger(activeInfo?.windowId) || !isInteger(activeInfo?.tabId) || replacedTabIds.has(activeInfo.tabId)) {
      return;
    }
    const routed = route(activeInfo.windowId, {
      kind: ControllerEventKind.TAB_ACTIVATED,
      tabId: activeInfo.tabId,
    });
    if (!routed) return;
    const record = records.get(activeInfo.windowId);
    if (!record) return;
    record.bootstrapBackgroundTabIds.clear();
    writeVerifiedActiveHint(
      activeInfo.windowId,
      record,
      activeInfo.tabId,
      "ZeuTab session activation write failed:"
    );
  }

  async function handleRemoved(tabId: number, removeInfo: chrome.tabs.OnRemovedInfo) {
    if (!isInteger(tabId) || !isInteger(removeInfo?.windowId)) return;
    provenance?.removed(tabId);
    pendingMovedTabSources.delete(tabId);
    pendingReplacementLookups.delete(tabId);
    if (replacedTabIds.has(tabId)) return;
    const windowId = removeInfo.windowId;
    const record = records.get(windowId) ?? getOrCreateRecord(windowId);
    if (!record) return;

    const wasBootstrapBackground = record.bootstrapBackgroundTabIds.delete(tabId);
    const activeAtRemoval = wasBootstrapBackground ? record.controller.getState().activeTabId : null;
    const observedBackgroundAtBootstrap =
      wasBootstrapBackground &&
      isInteger(activeAtRemoval) &&
      activeAtRemoval !== tabId;
    record.controller.dispatch({
      kind: ControllerEventKind.TAB_REMOVED,
      tabId,
      isWindowClosing: Boolean(removeInfo.isWindowClosing),
      ...(observedBackgroundAtBootstrap ? { observedBackgroundAtBootstrap: true } : {}),
    });

    if (removeInfo.isWindowClosing) {
      if (!record.verified) void ensureWindowValidated(windowId, record);
      return;
    }

    const pendingColdRemoval =
      record.controller.getState().pendingColdRemoval?.tabId === tabId;
    if (!pendingColdRemoval) {
      if (!record.verified) void ensureWindowValidated(windowId, record);
      return;
    }

    // Queue the recovery-hint read before later onActivated writes. The hint is
    // never proof of causality; only the controller may combine it with its
    // remove-first history after live normal-window validation. This also covers
    // the wake race where post-removal bootstrap completes before onRemoved is
    // delivered: seed-only active identity has activationRevision === 0.
    const hintPromise = sessionStore.readActiveTabHint(windowId).catch(() => {
      logger.warn("ZeuTab session recovery read failed:", REJECTED_OPERATION);
      return null;
    });
    const validationPromise = ensureWindowValidated(windowId, record);
    const [hint] = await Promise.all([hintPromise, validationPromise]);
    if (
      records.get(windowId) === record &&
      record.verified &&
      record.controller.getState().phase === ControllerPhase.READY
    ) {
      record.controller.dispatch({
        kind: ControllerEventKind.COLD_REMOVAL_HINT,
        tabId,
        matches: hint === tabId,
      });
    }
  }

  function writeVerifiedActiveHint(
    windowId: number,
    record: WindowRecord,
    tabId: number,
    failureMessage: string
  ) {
    const writeIfCurrent = () => {
      if (
        disposed ||
        records.get(windowId) !== record ||
        !record.verified ||
        record.controller.getState().activeTabId !== tabId
      ) {
        return;
      }
      const write = sessionStore.writeActiveTabHint(windowId, tabId);
      // Record genuine foreground interaction before future create attempts.
      if (sessionStore.noteAnchorInteraction) {
        ignorePromise(sessionStore.noteAnchorInteraction(windowId, tabId), logger,
          "ZeuTab anchor creation interaction failed:");
      }
      return write;
    };
    // For a warm record, enqueue immediately, ahead of any later removal.
    // For a cold record, never write a hint until normal-window validation.
    const write = record.verified
      ? Promise.resolve(writeIfCurrent())
      : ensureWindowValidated(windowId, record).then(writeIfCurrent);
    ignorePromise(write, logger, failureMessage);
  }

  function handleReplaced(addedTabId: number, removedTabId: number) {
    if (disposed || !isInteger(addedTabId) || !isInteger(removedTabId) ||
        addedTabId < 0 || removedTabId < 0 || addedTabId === removedTabId ||
        replacedTabIds.has(removedTabId)) return;
    replacedTabIds.add(removedTabId);
    provenance?.removed(removedTabId);
    provenance?.removed(addedTabId);
    pendingMovedTabSources.delete(removedTabId);
    pendingMovedTabSources.delete(addedTabId);
    pendingReplacementLookups.delete(removedTabId);

    const event = { kind: ControllerEventKind.TAB_REPLACED, addedTabId, removedTabId };
    const routed = new Set<WindowRecord>();
    // Chrome supplies IDs, not a window. Repair any known references now so
    // a close of the new active tab immediately afterwards uses its new ID.
    for (const [windowId, record] of records) {
      const state = record.controller.getState();
      if (state.activeTabId !== removedTabId && state.anchorTabId !== removedTabId &&
          state.pendingColdRemoval?.tabId !== removedTabId &&
          state.focusOperation?.tabId !== removedTabId &&
          state.pendingFocusIntent?.tabId !== removedTabId &&
          state.focusOperation?.causeRemovedTabId !== removedTabId &&
          state.pendingFocusIntent?.causeRemovedTabId !== removedTabId) continue;
      route(windowId, event);
      routed.add(record);
      if (state.activeTabId === removedTabId) {
        writeVerifiedActiveHint(
          windowId,
          record,
          addedTabId,
          "ZeuTab session replacement write failed:"
        );
      }
    }

    // A replacement may have no cached reference (cold worker, background
    // tab, or moved tab). Locate the added ID using the live Tabs API. Do not
    // let the asynchronous observation override an intervening event.
    const observed = new Map([...records].map(([windowId, record]) => [
      windowId, { record, revision: record.controller.getState().eventRevision },
    ]));
    pendingReplacementLookups.add(addedTabId);
    ignorePromise((async () => {
      try {
        const result = await adapter.readTabAnchorStatus(addedTabId);
        if (disposed || !pendingReplacementLookups.has(addedTabId) ||
            replacedTabIds.has(addedTabId) || result.kind !== MutationOutcomeKind.SUCCESS ||
            !isInteger(result.windowId)) return;
        const windowId = result.windowId;
        const current = records.get(windowId);
        const before = observed.get(windowId);
        const observationIsCurrent = current
          ? before?.record === current && before.revision === current.controller.getState().eventRevision
          : before === undefined;
        const observedActive = observationIsCurrent && result.active === true;
        if (current && routed.has(current)) return;
        const transition = route(windowId, observedActive ? { ...event, observedActive: true } : event);
        const record = records.get(windowId);
        if (transition && record && (observedActive || current?.controller.getState().activeTabId === addedTabId)) {
          writeVerifiedActiveHint(
            windowId,
            record,
            addedTabId,
            "ZeuTab session replacement write failed:"
          );
        }
      } finally {
        pendingReplacementLookups.delete(addedTabId);
      }
    })(), logger, "ZeuTab replacement lookup failed:");
  }

  function noteNativeRecovery(tab: chrome.tabs.Tab) {
    if (!tab.active || !isInteger(tab.id) || !isCommittedAnchorTab(tab) ||
        !sessionStore.noteAnchorInteraction) return;
    const tabId = tab.id;
    const record = records.get(tab.windowId);
    if (!record) return;
    const note = () => {
      if (disposed || records.get(tab.windowId) !== record || !record.verified) return;
      return sessionStore.noteAnchorInteraction(tab.windowId, tabId, true, async () => {
        // A delayed event that used to show a native NTP must not release
        // an existing creation streak. Recheck the live committed foreground page.
        const current = await adapter.readTabAnchorStatus(tabId, { committedOnly: true });
        return !disposed && records.get(tab.windowId) === record &&
          current.kind === MutationOutcomeKind.SUCCESS &&
          current.windowId === tab.windowId && current.active && current.isAnchor;
      });
    };
    ignorePromise(record.verified ? Promise.resolve(note()) :
      ensureWindowValidated(tab.windowId, record).then(note), logger,
      "ZeuTab anchor creation recovery failed:");
  }

  function handleCreated(tab: chrome.tabs.Tab) {
    if (!isInteger(tab?.windowId) || (isInteger(tab.id) && replacedTabIds.has(tab.id))) return;
    provenance?.created(tab);
    route(tab.windowId, { kind: ControllerEventKind.TAB_CREATED });
    noteNativeRecovery(tab);
  }

  function handleUpdated(tabId: number, changeInfo: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) {
    if (!isInteger(tabId) || !isInteger(tab?.windowId) || replacedTabIds.has(tabId)) return;
    const wasFresh = provenance?.isFresh(tabId) === true;
    // Observe every event before filtering; pending navigation or organization
    // may invalidate freshness even when the changeInfo keys look harmless.
    provenance?.updated(tab, changeInfo);

    if (!wasFresh && isMetadataOnlyUpdate(changeInfo) && tab.url &&
        !isNewTabUrl(tab.url) && !isNewTabUrl(tab.pendingUrl)) {
      const record = records.get(tab.windowId);
      if (record?.verified) {
        const state = record.controller.getState();
        if (state.phase === ControllerPhase.READY &&
            isInteger(state.anchorTabId) && state.anchorTabId !== tabId &&
            !state.reconciliation.operation && !state.reconciliation.requested &&
            !state.focusOperation && !state.pendingFocusIntent && !state.pendingColdRemoval) {
          // Only skip ordinary content metadata in an already-settled window.
          // No debounce/delay is added to any structural or focus event.
          return;
        }
      }
    }
    route(tab.windowId, {
      kind: ControllerEventKind.TAB_UPDATED,
      tabId,
      anchorStatus: isAnchorTab(tab) ? "anchor" : "not-anchor",
    });
    noteNativeRecovery(tab);
  }

  function handleMoved(tabId: number, moveInfo: chrome.tabs.OnMovedInfo) {
    if (!isInteger(moveInfo?.windowId) || replacedTabIds.has(tabId)) return;
    route(moveInfo.windowId, { kind: ControllerEventKind.TAB_MOVED });
  }

  function handleDetached(tabId: number, detachInfo: chrome.tabs.OnDetachedInfo) {
    if (!isInteger(tabId) || !isInteger(detachInfo?.oldWindowId) || replacedTabIds.has(tabId)) return;
    const windowId = detachInfo.oldWindowId;
    const record = records.get(windowId);
    record?.bootstrapBackgroundTabIds.delete(tabId);
    const detachedWasKnownAnchor =
      record?.verified === true &&
      record.controller.getState().anchorTabId === tabId;

    route(windowId, {
      kind: ControllerEventKind.TAB_DETACHED,
      tabId,
    });

    // Do not perform a destructive mutation while the user is still dragging.
    // A newly created window can still be awaiting live type validation here.
    const sourceRecord = records.get(windowId);
    if (
      !detachedWasKnownAnchor &&
      sourceRecord &&
      typeof adapter.readTabAnchorStatus === "function" &&
      typeof adapter.removeOrphanedAnchor === "function"
    ) {
      pendingMovedTabSources.set(tabId, { windowId, sourceRecord });
    }
  }

  function handleAttached(tabId: number, attachInfo: chrome.tabs.OnAttachedInfo) {
    if (!isInteger(tabId) || !isInteger(attachInfo?.newWindowId) || replacedTabIds.has(tabId)) return;
    records.get(attachInfo.newWindowId)?.bootstrapBackgroundTabIds.delete(tabId);
    route(attachInfo.newWindowId, {
      kind: ControllerEventKind.TAB_ATTACHED,
      tabId,
    });

    const pending = pendingMovedTabSources.get(tabId);
    if (!pending) return;
    pendingMovedTabSources.delete(tabId);
    const { windowId, sourceRecord } = pending;
    if (windowId === attachInfo.newWindowId) return;

    ignorePromise(
      (async () => {
        // Moving an anchor itself is not a reason to close a New Tab window.
        // This live check also covers detach events from unseeded windows.
        const moved = await adapter.readTabAnchorStatus(tabId);
        if (
          replacedTabIds.has(tabId) ||
          moved?.kind !== MutationOutcomeKind.SUCCESS ||
          moved.isAnchor !== false ||
          moved.windowId !== attachInfo.newWindowId ||
          records.get(windowId) !== sourceRecord
        ) {
          return;
        }

        const verified = await ensureWindowValidated(windowId, sourceRecord);
        if (!verified || replacedTabIds.has(tabId) || records.get(windowId) !== sourceRecord) return;

        // The adapter checks the actual source window (normal + sole anchor)
        // before removing anything. Do not infer emptiness from event history.
        const result = await adapter.removeOrphanedAnchor(windowId);
        if (
          result?.kind === MutationOutcomeKind.TRANSIENT_EXHAUSTED &&
          !replacedTabIds.has(tabId) &&
          records.get(windowId) === sourceRecord
        ) {
          // One more bounded round for the documented drag-edit restriction;
          // never create an unbounded retry loop or remove the whole window.
          await adapter.removeOrphanedAnchor(windowId);
        }
      })(),
      logger,
      "ZeuTab orphan-window cleanup failed:"
    );
  }

  function handleWindowCreated(window: chrome.windows.Window) {
    if (disposed || !isInteger(window?.id)) return;
    if (window.type !== NORMAL_WINDOW_TYPE) {
      if (typeof window.type === "string" && window.type.length > 0) {
        nonNormalWindowIds.add(window.id);
        const existing = records.get(window.id);
        if (existing && !existing.verified) discardRecord(window.id, existing);
      }
      return;
    }
    const record = getOrCreateRecord(window.id);
    void ensureWindowValidated(window.id, record);
  }

  function handleWindowRemoved(windowId: number) {
    if (!isInteger(windowId)) return;
    for (const [tabId, pending] of pendingMovedTabSources) {
      if (pending.windowId === windowId) pendingMovedTabSources.delete(tabId);
    }
    nonNormalWindowIds.delete(windowId);
    removedWindowIds.add(windowId);
    const record = records.get(windowId);
    if (record) discardRecord(windowId, record);
    ignorePromise(
      sessionStore.clearWindow(windowId),
      logger,
      "ZeuTab session cleanup failed:"
    );
  }

  function dispose() {
    disposed = true;
    cancelBootstrapRetry();
    for (const [windowId, record] of records) discardRecord(windowId, record);
    pendingMovedTabSources.clear();
    pendingReplacementLookups.clear();
    replacedTabIds.clear();
    nonNormalWindowIds.clear();
    removedWindowIds.clear();
  }

  return Object.freeze({
    dispose,
    handleReplaced,
    bootstrapAllWindows,
    handleActivated,
    handleRemoved,
    handleCreated,
    handleUpdated,
    handleMoved,
    handleDetached,
    handleAttached,
    handleWindowCreated,
    handleWindowRemoved,
    hasController(windowId: number) {
      return records.get(windowId)?.verified === true;
    },
    getControllerState(windowId: number) {
      const record = records.get(windowId);
      return record?.verified ? record.controller.getState() : undefined;
    },
  });
}
