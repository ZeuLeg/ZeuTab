import { isAnchorTab, isCommittedAnchorTab, isUserOrganizedTab } from "./anchor.js";
import type { AnchorDisposition, AnchorProvenance } from "./anchor-provenance.js";
import type { SessionStore } from "./window-controller-session.js";
import { CHROME_NEWTAB_URL, NORMAL_WINDOW_TYPE, isInteger } from "./constants.js";
import { planReconciliation, ReconcilePlanKind, type ReconcileTabSnapshot, type ReconcileWindowSnapshot } from "./reconcile-plan.js";
import {
  DEFAULT_TAB_MUTATION_RETRY_POLICY,
  MutationOutcomeKind,
  runTabMutationWithRetry,
  type MutationKind,
  type FailureKind,
  type MutationResult,
  type RetryOptions,
} from "./tab-mutation-policy.js";

const MISSING_TAB_ERROR_FRAGMENT = "No tab with id:";
const MISSING_WINDOW_ERROR_FRAGMENT = "No window with id:";
const ORPHAN_COMMIT_MAX_CHECKS = 10;
const ORPHAN_COMMIT_CHECK_DELAY_MS = 100;

export type AdapterResult<T extends object = Record<never, never>> =
  | ({ kind: "success" } & T)
  | { kind: FailureKind; attempts?: number; reason?: string };
export interface WindowBootstrap {
  activeTabId: number;
  snapshot: ReconcileWindowSnapshot;
}
type PopulatedWindow = chrome.windows.Window & { id: number; type: NonNullable<chrome.windows.Window["type"]>; tabs: chrome.tabs.Tab[] };
interface AdapterOptions {
  chromeApi?: Pick<typeof chrome, "tabs" | "windows">;
  isActive?: () => boolean;
  provenance?: AnchorProvenance;
  sessionStore?: Pick<SessionStore, "reserveAnchorCreation" | "finishAnchorCreation" | "cancelAnchorCreation" | "markAnchorDuplicateRemoval" | "cancelAnchorDuplicateRemoval">;
  retryPolicy?: RetryOptions;
  sleep?: NonNullable<RetryOptions["sleep"]>;
}
interface MutationContext { windowId: number; tabIds?: number[] }

class SemanticMutationError extends Error {
  declare kind: FailureKind;
  constructor(kind: FailureKind) {
    super(kind);
    this.kind = kind;
  }
}

function errorMessage(error: unknown) {
  if (typeof error === "string") return error;
  const message = (error as { message?: unknown } | null | undefined)?.message;
  if (typeof message === "string") return message;
  return String(error ?? "");
}

function isMissingTabError(error: unknown) {
  return errorMessage(error).includes(MISSING_TAB_ERROR_FRAGMENT);
}

function isMissingWindowError(error: unknown) {
  return errorMessage(error).includes(MISSING_WINDOW_ERROR_FRAGMENT);
}

function outcome<K extends MutationKind>(kind: K): { kind: K };
function outcome<K extends MutationKind, T extends object>(kind: K, details: T): T & { kind: K };
function outcome(kind: MutationKind, details = {}) {
  return { ...details, kind };
}

function fatal(reason: string, details: { attempts?: number } = {}) {
  return outcome(MutationOutcomeKind.FATAL, { ...details, reason });
}

function compareNormalizedTabs(left: ReconcileTabSnapshot, right: ReconcileTabSnapshot) {
  return left.index - right.index || left.id - right.id;
}

function assertLiveWindowShape(liveWindow: chrome.windows.Window, expectedWindowId?: number): asserts liveWindow is PopulatedWindow {
  if (!liveWindow || typeof liveWindow !== "object") {
    throw new TypeError("Chrome window snapshot is missing");
  }
  if (!isInteger(liveWindow.id)) {
    throw new TypeError("Chrome window snapshot has no integer id");
  }
  if (
    expectedWindowId !== undefined &&
    liveWindow.id !== expectedWindowId
  ) {
    throw new TypeError("Chrome window snapshot id does not match the request");
  }
  if (typeof liveWindow.type !== "string") {
    throw new TypeError("Chrome window snapshot has no window type");
  }
  if (!Array.isArray(liveWindow.tabs)) {
    throw new TypeError("Chrome window snapshot was not populated with tabs");
  }
}

export function normalizeWindowSnapshot(liveWindow: chrome.windows.Window, expectedWindowId?: number, classify?: (tab: chrome.tabs.Tab) => AnchorDisposition): ReconcileWindowSnapshot {
  assertLiveWindowShape(liveWindow, expectedWindowId);

  const seenIds = new Set();
  const seenIndexes = new Set();
  const tabs = liveWindow.tabs.map((tab) => {
    if (!tab || typeof tab !== "object") {
      throw new TypeError("Chrome tab snapshot is missing");
    }
    if (!isInteger(tab.id)) {
      throw new TypeError("Chrome tab snapshot has no integer id");
    }
    if (!isInteger(tab.index) || tab.index < 0) {
      throw new TypeError("Chrome tab snapshot has an invalid index");
    }
    if (tab.windowId !== liveWindow.id) {
      throw new TypeError("Chrome tab snapshot belongs to a different window");
    }
    if (seenIds.has(tab.id)) {
      throw new TypeError("Chrome window snapshot contains a duplicate tab id");
    }
    if (seenIndexes.has(tab.index)) {
      throw new TypeError("Chrome window snapshot contains a duplicate tab index");
    }
    seenIds.add(tab.id);
    seenIndexes.add(tab.index);

    return {
      id: tab.id,
      index: tab.index,
      isAnchor: isAnchorTab(tab),
      ...(classify ? classify(tab) : {}),
    };
  });

  tabs.sort(compareNormalizedTabs);
  for (const [position, tab] of tabs.entries()) {
    if (tab.index !== position) {
      throw new TypeError("Chrome window snapshot has non-contiguous tab indexes");
    }
  }

  return {
    windowType: liveWindow.type,
    tabs,
  };
}

export function normalizeWindowBootstrap(liveWindow: chrome.windows.Window, expectedWindowId?: number, classify?: (tab: chrome.tabs.Tab) => AnchorDisposition): WindowBootstrap {
  const snapshot = normalizeWindowSnapshot(liveWindow, expectedWindowId, classify);
  const activeTabs = (liveWindow.tabs ?? []).filter((tab) => tab.active === true);
  const [activeTab] = activeTabs;
  if (activeTabs.length !== 1 || !isInteger(activeTab?.id)) {
    throw new TypeError("Chrome window bootstrap has no unique active tab");
  }
  return { activeTabId: activeTab.id, snapshot };
}

function stripMutationValue(result: MutationResult<unknown>, details: { tabId?: number } = {}): AdapterResult<{ attempts: number; tabId?: number }> {
  if (result.kind === MutationOutcomeKind.SUCCESS) {
    return outcome(MutationOutcomeKind.SUCCESS, {
      attempts: result.attempts,
      ...details,
    });
  }
  return result;
}

function validateReturnedTab(result: MutationResult<chrome.tabs.Tab | chrome.tabs.Tab[] | undefined>, { windowId, tabId, includeTabId = false }: { windowId: number; tabId?: number; includeTabId?: boolean }): AdapterResult<{ attempts: number; tabId?: number }> {
  if (result.kind !== MutationOutcomeKind.SUCCESS) return result;

  const returnedTab = result.value as chrome.tabs.Tab | undefined;
  if (
    !returnedTab ||
    typeof returnedTab !== "object" ||
    !isInteger(returnedTab.id) ||
    !isInteger(returnedTab.windowId)
  ) {
    return fatal("invalid-mutation-result", { attempts: result.attempts });
  }

  if (tabId !== undefined && returnedTab.id !== tabId) {
    return outcome(MutationOutcomeKind.TAB_GONE, {
      attempts: result.attempts,
      reason: "unexpected-tab-id",
    });
  }

  if (returnedTab.windowId !== windowId) {
    return outcome(MutationOutcomeKind.TAB_GONE, {
      attempts: result.attempts,
      reason: "tab-not-in-window",
    });
  }

  return stripMutationValue(
    result,
    includeTabId ? { tabId: returnedTab.id } : undefined
  );
}

export function createChromeAdapter(options: AdapterOptions = {}) {
  const {
    chromeApi = globalThis.chrome,
    isActive = () => true,
    provenance,
    sessionStore,
    retryPolicy = DEFAULT_TAB_MUTATION_RETRY_POLICY,
    sleep,
  } = options;

  if (!chromeApi?.tabs || !chromeApi?.windows) {
    throw new TypeError("Chrome adapter requires chrome.tabs and chrome.windows");
  }

  async function withConsent<T>(operation: () => Promise<T>): Promise<T> {
    if (!isActive()) throw new SemanticMutationError(MutationOutcomeKind.FATAL);
    const result = await operation();
    if (!isActive()) throw new SemanticMutationError(MutationOutcomeKind.FATAL);
    return result;
  }

  async function inspectWindow(windowId: number) {
    try {
      const liveWindow = await withConsent(() => chromeApi.windows.get(windowId));
      if (!liveWindow || liveWindow.id !== windowId) {
        return fatal("invalid-live-window");
      }
      return { kind: MutationOutcomeKind.SUCCESS, window: liveWindow };
    } catch (error) {
      if (isMissingWindowError(error)) {
        return outcome(MutationOutcomeKind.WINDOW_GONE);
      }
      return fatal("window-read-failed");
    }
  }

  async function inspectTab(tabId: number) {
    try {
      const tab = await withConsent(() => chromeApi.tabs.get(tabId));
      if (!tab || tab.id !== tabId || !isInteger(tab.windowId)) {
        return fatal("invalid-live-tab");
      }
      return { kind: MutationOutcomeKind.SUCCESS, tab };
    } catch (error) {
      if (isMissingTabError(error)) return outcome(MutationOutcomeKind.TAB_GONE);
      return fatal("tab-read-failed");
    }
  }

  async function validateDestructiveTargets(windowId: number, tabIds: number[], { requireAnchor = false } = {}) {
    const windowResult = await inspectWindow(windowId);
    if (windowResult.kind !== MutationOutcomeKind.SUCCESS) return windowResult;
    if (windowResult.window.type !== NORMAL_WINDOW_TYPE) {
      return fatal("non-normal-window");
    }

    for (const tabId of tabIds) {
      const tabResult = await inspectTab(tabId);
      if (tabResult.kind === MutationOutcomeKind.TAB_GONE) {
        const currentWindow = await inspectWindow(windowId);
        if (currentWindow.kind !== MutationOutcomeKind.SUCCESS) return currentWindow;
        return tabResult;
      }
      if (tabResult.kind !== MutationOutcomeKind.SUCCESS) return tabResult;
      if (tabResult.tab.windowId !== windowId) {
        return outcome(MutationOutcomeKind.TAB_GONE, {
          reason: "tab-not-in-window",
        });
      }
      if (requireAnchor && !isAnchorTab(tabResult.tab)) {
        return outcome(MutationOutcomeKind.TAB_GONE, {
          reason: "tab-no-longer-anchor",
        });
      }
    }

    return outcome(MutationOutcomeKind.SUCCESS);
  }

  async function classifyMutationFailure(error: unknown, { windowId, tabIds = [] }: MutationContext) {
    if (error instanceof SemanticMutationError) return error.kind;
    if (isMissingWindowError(error)) return MutationOutcomeKind.WINDOW_GONE;

    const windowResult = await inspectWindow(windowId);
    if (windowResult.kind === MutationOutcomeKind.WINDOW_GONE) {
      return MutationOutcomeKind.WINDOW_GONE;
    }
    if (windowResult.kind !== MutationOutcomeKind.SUCCESS) {
      return MutationOutcomeKind.FATAL;
    }

    if (isMissingTabError(error)) return MutationOutcomeKind.TAB_GONE;

    for (const tabId of tabIds) {
      const tabResult = await inspectTab(tabId);
      if (tabResult.kind === MutationOutcomeKind.TAB_GONE) {
        return MutationOutcomeKind.TAB_GONE;
      }
      if (tabResult.kind !== MutationOutcomeKind.SUCCESS) {
        return MutationOutcomeKind.FATAL;
      }
      if (tabResult.tab.windowId !== windowId) {
        return MutationOutcomeKind.TAB_GONE;
      }
    }

    return MutationOutcomeKind.FATAL;
  }

  function runMutation<T>(operation: () => Promise<T>, context: MutationContext, policy: RetryOptions = retryPolicy) {
    return runTabMutationWithRetry(operation, {
      ...policy,
      ...(sleep ? { sleep } : {}),
      classifyTerminalError: (error) =>
        classifyMutationFailure(error, context),
    });
  }

  async function requireDestructiveTargets(windowId: number, tabIds: number[], options = {}) {
    const validation = await validateDestructiveTargets(windowId, tabIds, options);
    if (validation.kind !== MutationOutcomeKind.SUCCESS) {
      throw new SemanticMutationError(validation.kind);
    }
  }

  function readWindowSnapshot(windowId: number, options: { includeCommitEvidence: true }): Promise<AdapterResult<{ snapshot: ReconcileWindowSnapshot; committedAnchorIds: Set<number> }>>;
  function readWindowSnapshot(windowId: number, options?: { includeCommitEvidence?: boolean; includeCreationEvidence?: boolean }): Promise<AdapterResult<{ snapshot: ReconcileWindowSnapshot; committedAnchorIds?: Set<number>; backgroundCandidateIds?: number[] }>>;
  async function readWindowSnapshot(
    windowId: number,
    { includeCommitEvidence = false, includeCreationEvidence = false } = {}
  ): Promise<AdapterResult<{ snapshot: ReconcileWindowSnapshot; committedAnchorIds?: Set<number>; backgroundCandidateIds?: number[] }>> {
    try {
      const liveWindow = await withConsent(() => chromeApi.windows.get(windowId, { populate: true }));
      const snapshot = normalizeWindowSnapshot(liveWindow, windowId, provenance?.classify);
      return outcome(MutationOutcomeKind.SUCCESS, {
        snapshot,
        ...(includeCreationEvidence ? {
          backgroundCandidateIds: (liveWindow.tabs ?? [])
            // URL snapshots can briefly alternate between native and redirected.
            // Never refill the budget solely on a background tab's URL.
            .filter(tab => !tab.active && !isUserOrganizedTab(tab))
            .map(tab => tab.id).filter(isInteger),
        } : {}),
        ...(includeCommitEvidence
          ? {
              committedAnchorIds: new Set(
                (liveWindow.tabs ?? []).filter(isCommittedAnchorTab).map((tab) => tab.id).filter(isInteger)
              ),
            }
          : {}),
      });
    } catch (error) {
      if (isMissingWindowError(error)) return outcome(MutationOutcomeKind.WINDOW_GONE);
      return fatal("snapshot-read-failed");
    }
  }

  // Read the moved tab after onAttached. A New Tab being moved must not
  // trigger cleanup of an intentionally empty source window, even when its
  // controller has not finished discovering the anchor identity.
  async function readTabAnchorStatus(tabId: number, { committedOnly = false } = {}) {
    const result = await inspectTab(tabId);
    if (result.kind !== MutationOutcomeKind.SUCCESS) return result;
    return outcome(MutationOutcomeKind.SUCCESS, {
      isAnchor: committedOnly ? isCommittedAnchorTab(result.tab) : isAnchorTab(result.tab),
      windowId: result.tab.windowId,
      active: result.tab.active === true,
    });
  }

  async function readNormalWindowSnapshots() {
    try {
      const liveWindows = await withConsent(() => chromeApi.windows.getAll({
        populate: true,
        windowTypes: [NORMAL_WINDOW_TYPE],
      }));
      const windowSnapshots = liveWindows.map((liveWindow) => {
        if (!isInteger(liveWindow?.id)) {
          throw new TypeError("Chrome window snapshot has no integer id");
        }
        return {
          windowId: liveWindow.id,
          snapshot: normalizeWindowSnapshot(liveWindow, liveWindow.id, provenance?.classify),
        };
      });
      return outcome(MutationOutcomeKind.SUCCESS, { windowSnapshots });
    } catch {
      return fatal("snapshot-read-failed");
    }
  }

  async function readWindowBootstrap(windowId: number) {
    try {
      const liveWindow = await withConsent(() => chromeApi.windows.get(windowId, { populate: true }));
      return outcome(
        MutationOutcomeKind.SUCCESS,
        normalizeWindowBootstrap(liveWindow, windowId, provenance?.classify)
      );
    } catch (error) {
      if (isMissingWindowError(error)) return outcome(MutationOutcomeKind.WINDOW_GONE);
      return fatal("bootstrap-read-failed");
    }
  }

  async function readNormalWindowBootstraps() {
    try {
      const liveWindows = await withConsent(() => chromeApi.windows.getAll({
        populate: true,
        windowTypes: [NORMAL_WINDOW_TYPE],
      }));
      const windowBootstraps: Array<WindowBootstrap & { windowId: number }> = [];
      let incomplete = false;
      for (const liveWindow of liveWindows) {
        try {
          if (!isInteger(liveWindow?.id)) {
            throw new TypeError("Chrome window bootstrap has no integer id");
          }
          windowBootstraps.push({
            windowId: liveWindow.id,
            ...normalizeWindowBootstrap(liveWindow, liveWindow.id, provenance?.classify),
          });
        } catch {
          // A transiently malformed window must not block healthy peers.
          // Never seed the invalid window; let the runtime retry discovery.
          incomplete = true;
        }
      }
      return outcome(MutationOutcomeKind.SUCCESS, { windowBootstraps, incomplete });
    } catch {
      return fatal("bootstrap-read-failed");
    }
  }

  const creatingWindows = new Set<number>();

  async function createRightmostAnchor(windowId: number, { active = false } = {}) {
    // Focus recovery can supersede reconciliation while its Chrome call is
    // still outstanding. Share the same reservation in a window.
    if (sessionStore && creatingWindows.has(windowId)) return fatal("anchor-creation-in-flight");
    creatingWindows.add(windowId);
    try {
      return await createAnchor(windowId, active);
    } finally {
      creatingWindows.delete(windowId);
    }
  }

  async function createAnchor(windowId: number, active: boolean) {
    let attemptedCreation = false;
    let reserved = false;
    let retryFoundAnchor = false;
    const result = await runMutation(
      async () => {
        const snapshotResult = await readWindowSnapshot(windowId, { includeCreationEvidence: Boolean(sessionStore) });
        if (snapshotResult.kind !== MutationOutcomeKind.SUCCESS) {
          throw new SemanticMutationError(snapshotResult.kind);
        }
        if (snapshotResult.snapshot.windowType !== NORMAL_WINDOW_TYPE) {
          throw new SemanticMutationError(MutationOutcomeKind.FATAL);
        }

        // A drag lock can leave the original create plan waiting while the
        // user opens a suitable New Tab. A retry is a new mutation; avoid a
        // needless duplicate and let reconciliation use the newer snapshot.
        if (
          attemptedCreation &&
          planReconciliation(snapshotResult.snapshot).kind !== ReconcilePlanKind.CREATE_ANCHOR
        ) {
          retryFoundAnchor = true;
          throw new SemanticMutationError(MutationOutcomeKind.TAB_GONE);
        }
        if (sessionStore && !reserved) {
          reserved = await sessionStore.reserveAnchorCreation(windowId, snapshotResult.backgroundCandidateIds ?? []);
          if (!reserved) throw new SemanticMutationError(MutationOutcomeKind.FATAL);
        }
        attemptedCreation = true;
        const created = await withConsent(() => chromeApi.tabs.create({
          windowId,
          index: snapshotResult.snapshot.tabs.length,
          url: CHROME_NEWTAB_URL,
          active,
        }));
        provenance?.ownedCreated(created);
        if (sessionStore && created && isInteger(created.id) && created.windowId === windowId) {
          await sessionStore.finishAnchorCreation(windowId, created.id);
        }
        return created;
      },
      { windowId }
    );

    if (reserved && (retryFoundAnchor || result.kind === MutationOutcomeKind.TRANSIENT_EXHAUSTED)) {
      await sessionStore?.cancelAnchorCreation(windowId);
    }
    return validateReturnedTab(result, { windowId, includeTabId: true });
  }

  async function activateTab(windowId: number, tabId: number, canRetry: () => boolean = () => true) {
    let firstAttempt = true;
    const result = await runMutation(
      async () => {
        if (!firstAttempt) {
          if (!canRetry()) throw new SemanticMutationError(MutationOutcomeKind.FATAL);
          // A retry is a new mutation, not a continuation of an issued call.
          // Revalidate the target and check focus ownership again after the reads.
          await requireDestructiveTargets(windowId, [tabId], { requireAnchor: true });
          if (!canRetry()) throw new SemanticMutationError(MutationOutcomeKind.FATAL);
        }
        firstAttempt = false;
        return withConsent(() => chromeApi.tabs.update(tabId, { active: true }));
      },
      { windowId, tabIds: [tabId] }
    );
    return validateReturnedTab(result, { windowId, tabId });
  }

  async function moveTabRight(windowId: number, tabId: number) {
    const result = await runMutation(
      async () => {
        await requireDestructiveTargets(windowId, [tabId], { requireAnchor: true });
        return withConsent(() => chromeApi.tabs.move(tabId, { index: -1 }));
      },
      { windowId, tabIds: [tabId] },
      // Chrome can lock editing well past onMoved. Keep the first attempts
      // responsive, then poll less often without relying on unrelated events.
      options.retryPolicy ?? { maxAttempts: 21, retryDelayForAttempt: (n) => n <= 4 ? 100 : 250 }
    );
    return validateReturnedTab(result, { windowId, tabId });
  }

  async function removeTabs(windowId: number, tabIds: number | number[]) {
    const ids = Array.isArray(tabIds) ? [...tabIds] : [tabIds];
    if (
      ids.length === 0 ||
      ids.some((tabId) => !isInteger(tabId)) ||
      new Set(ids).size !== ids.length
    ) {
      return fatal("invalid-tab-ids", { attempts: 0 });
    }

    let markedOwnedTab: number | null = null;
    let issuedRemoval = false;
    const result = await runMutation(
      async () => {
        // Mark the exact owned candidate before obtaining fresh destructive
        // evidence, so the storage await cannot stale that evidence.
        if (sessionStore && markedOwnedTab === null) {
          markedOwnedTab = await sessionStore.markAnchorDuplicateRemoval(windowId, ids);
        }
        // Re-plan from one fresh populated window inside every retry. Closing
        // requires stronger evidence than recognizing a prospective anchor.
        const observation = await readWindowSnapshot(windowId, {
          includeCommitEvidence: true,
        });
        if (observation.kind !== MutationOutcomeKind.SUCCESS) {
          throw new SemanticMutationError(observation.kind);
        }
        if (observation.snapshot.windowType !== NORMAL_WINDOW_TYPE) {
          throw new SemanticMutationError(MutationOutcomeKind.FATAL);
        }
        const plan = planReconciliation(observation.snapshot);
        const duplicates = new Set(plan.duplicateTabIds ?? []);
        if (
          !isInteger(plan.survivorTabId) ||
          !observation.committedAnchorIds.has(plan.survivorTabId) ||
          ids.some(
            (id) => !duplicates.has(id) || !observation.committedAnchorIds.has(id) || provenance?.isFresh(id) !== true
          )
        ) {
          throw new SemanticMutationError(MutationOutcomeKind.TAB_GONE);
        }
        issuedRemoval = true;
        return withConsent(() => chromeApi.tabs.remove(ids));
      },
      { windowId, tabIds: ids }
    );
    if (sessionStore && markedOwnedTab !== null && result.kind !== MutationOutcomeKind.SUCCESS) {
      // A failed validation or a definite surviving tab must not cause a
      // subsequent ordinary user closure to look like our own removal.
      const observation = issuedRemoval ? await readWindowSnapshot(windowId) : null;
      if (!issuedRemoval || (observation?.kind === MutationOutcomeKind.SUCCESS &&
          observation.snapshot.tabs.some(tab => tab.id === markedOwnedTab))) {
        await sessionStore.cancelAnchorDuplicateRemoval(windowId, markedOwnedTab);
      }
    }
    return stripMutationValue(result);
  }

  /**
   * A tab moved out of a window may leave only ZeuTab's New Tab anchor.
   * Remove that one tab (rather than removing the window) so a concurrent
   * incoming tab cannot be closed together with the original window.
   * The eligibility check is repeated inside the mutation retry boundary.
   */
  async function removeOrphanedAnchor(windowId: number) {
    const result = await runMutation(
      async () => {
        const observation = await readWindowSnapshot(windowId);
        if (observation.kind !== MutationOutcomeKind.SUCCESS) {
          throw new SemanticMutationError(observation.kind);
        }
        const { snapshot } = observation;
        const [anchor] = snapshot.tabs;
        if (
          snapshot.windowType !== NORMAL_WINDOW_TYPE ||
          snapshot.tabs.length !== 1 ||
          !anchor?.isAnchor ||
          anchor.removable !== true
        ) {
          return { removed: false };
        }

        const anchorId = anchor.id;
        await requireDestructiveTargets(windowId, [anchorId]);
        // A newly created background anchor may still be navigating while the
        // final content tab detaches. Wait briefly for committed-page evidence,
        // rechecking the complete orphan invariant on every observation.
        const pause = sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
        for (let check = 1; check <= ORPHAN_COMMIT_MAX_CHECKS; check += 1) {
          const finalRead = await readWindowSnapshot(windowId, {
            includeCommitEvidence: true,
          });
          if (finalRead.kind !== MutationOutcomeKind.SUCCESS) {
            throw new SemanticMutationError(finalRead.kind);
          }
          const [finalAnchor] = finalRead.snapshot.tabs;
          if (
            finalRead.snapshot.windowType !== NORMAL_WINDOW_TYPE ||
            finalRead.snapshot.tabs.length !== 1 ||
            !finalAnchor ||
            finalAnchor.id !== anchorId ||
            !finalAnchor.isAnchor ||
            finalAnchor.removable !== true ||
            provenance?.isFresh(anchorId) !== true
          ) {
            return { removed: false };
          }
          if (finalRead.committedAnchorIds.has(anchorId)) {
            // The last tab's removal lets Chrome close the otherwise empty window.
            await withConsent(() => chromeApi.tabs.remove(anchorId));
            return { removed: true };
          }
          if (check < ORPHAN_COMMIT_MAX_CHECKS) {
            await pause(ORPHAN_COMMIT_CHECK_DELAY_MS);
          }
        }
        return { removed: false };
      },
      { windowId }
    );

    if (result.kind !== MutationOutcomeKind.SUCCESS) return result;
    return outcome(MutationOutcomeKind.SUCCESS, {
      removed: result.value?.removed === true,
    });
  }

  return Object.freeze({
    readWindowSnapshot,
    readTabAnchorStatus,
    readNormalWindowSnapshots,
    readWindowBootstrap,
    readNormalWindowBootstraps,
    createRightmostAnchor,
    activateTab,
    moveTabRight,
    removeTabs,
    removeOrphanedAnchor,
  });
}

export type ChromeAdapter = ReturnType<typeof createChromeAdapter>;
