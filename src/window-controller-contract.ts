import { isInteger } from "./constants.js";
import { MutationOutcomeKind, type MutationKind } from "./tab-mutation-policy.js";

export const ControllerPhase = Object.freeze({
  UNSEEDED: "unseeded",
  READY: "ready",
  CLOSED: "closed",
});

export const ControllerEventKind = Object.freeze({
  BOOTSTRAP_SEEDED: "BootstrapSeeded",
  COLD_REMOVAL_HINT: "ColdRemovalHint",
  TAB_ACTIVATED: "TabActivated",
  TAB_REMOVED: "TabRemoved",
  TAB_REPLACED: "TabReplaced",
  TAB_CREATED: "TabCreated",
  TAB_UPDATED: "TabUpdated",
  TAB_MOVED: "TabMoved",
  TAB_DETACHED: "TabDetached",
  TAB_ATTACHED: "TabAttached",
  RECONCILIATION_REQUESTED: "ReconciliationRequested",
  FOCUS_COMPLETED: "FocusCompleted",
  RECONCILE_COMPLETED: "ReconcileCompleted",
  WINDOW_REMOVED: "WindowRemoved",
});

export const ControllerEffectKind = Object.freeze({
  FOCUS_KNOWN_ANCHOR: "FocusKnownAnchor",
  RECOVER_FOCUSED_ANCHOR: "RecoverFocusedAnchor",
  RUN_RECONCILIATION: "RunReconciliation",
  SCHEDULE_RECONCILIATION: "ScheduleReconciliation",
});

type Phase = typeof ControllerPhase[keyof typeof ControllerPhase];
export type ControllerKind = typeof ControllerEventKind[keyof typeof ControllerEventKind];
export type StructuralEvent =
  | { kind: "TabCreated" | "TabMoved" }
  | { kind: "TabUpdated"; tabId: number; anchorStatus: "anchor" | "not-anchor" }
  | { kind: "TabDetached" | "TabAttached"; tabId: number };
export type FocusCompleted = { kind: "FocusCompleted"; operationId: number; outcome: MutationKind };
export type ReconcileCompleted = { kind: "ReconcileCompleted"; operationId: number; outcome: MutationKind; anchorTabId?: number | null };
export type ControllerEvent =
  | StructuralEvent
  | { kind: "BootstrapSeeded"; observedRevision: number; activeTabId: number | null; anchorTabId: number | null }
  | { kind: "ColdRemovalHint"; tabId: number; matches: boolean }
  | { kind: "TabActivated"; tabId: number }
  | { kind: "TabRemoved"; tabId: number; isWindowClosing: boolean; observedBackgroundAtBootstrap?: true }
  | { kind: "TabReplaced"; removedTabId: number; addedTabId: number; observedActive?: true }
  | { kind: "ReconciliationRequested"; reason?: string }
  | FocusCompleted | ReconcileCompleted
  | { kind: "WindowRemoved" };
type FocusBase = { causeRemovedTabId: number; activationRevision: number; fallbackUsed: boolean };
export type FocusIntent = FocusBase & (
  | { kind: "FocusKnownAnchor"; tabId: number; maxActivationRevision?: never }
  | { kind: "RecoverFocusedAnchor"; maxActivationRevision: number; tabId?: never }
);
export type FocusOperation = FocusIntent & { operationId: number };
export type ReconcileEffect = { kind: "RunReconciliation"; operationId: number; startedRevision: number };
export type ScheduleEffect = { kind: "ScheduleReconciliation"; originatingOperationId: number; reason: MutationKind };
export type ControllerEffect = FocusOperation | ReconcileEffect | ScheduleEffect;
interface ColdRemoval {
  tabId: number;
  removedWasAnchor: boolean;
  activationRevisionAtRemoval: number;
  activationsAfterRemoval: number;
  hintMatched: boolean;
}
export interface ControllerState {
  phase: Phase;
  eventRevision: number;
  activationRevision: number;
  activeTabId: number | null;
  anchorTabId: number | null;
  pendingColdRemoval: ColdRemoval | null;
  nextOperationId: number;
  focusOperation: FocusOperation | null;
  pendingFocusIntent: FocusIntent | null;
  reconciliation: { requested: boolean; operation: { operationId: number; startedRevision: number } | null };
}
type Transition = { state: ControllerState; effects: ControllerEffect[] };

const OUTCOMES = new Set(Object.values(MutationOutcomeKind));
const STRUCTURAL_EVENTS = new Set<ControllerKind>([
  ControllerEventKind.TAB_REPLACED,
  ControllerEventKind.TAB_CREATED,
  ControllerEventKind.TAB_UPDATED,
  ControllerEventKind.TAB_MOVED,
  ControllerEventKind.TAB_DETACHED,
  ControllerEventKind.TAB_ATTACHED,
]);

export function createWindowControllerState(): ControllerState {
  return {
    phase: ControllerPhase.UNSEEDED,
    eventRevision: 0,
    activationRevision: 0,
    activeTabId: null,
    anchorTabId: null,
    pendingColdRemoval: null,
    nextOperationId: 1,
    focusOperation: null,
    pendingFocusIntent: null,
    reconciliation: {
      requested: false,
      operation: null,
    },
  };
}

function cloneState(state: ControllerState) {
  return {
    ...state,
    pendingColdRemoval: state.pendingColdRemoval
      ? { ...state.pendingColdRemoval }
      : null,
    focusOperation: state.focusOperation ? { ...state.focusOperation } : null,
    pendingFocusIntent: state.pendingFocusIntent
      ? { ...state.pendingFocusIntent }
      : null,
    reconciliation: {
      ...state.reconciliation,
      operation: state.reconciliation.operation
        ? { ...state.reconciliation.operation }
        : null,
    },
  };
}

function takeOperationId(state: ControllerState) {
  const operationId = state.nextOperationId;
  state.nextOperationId += 1;
  return operationId;
}

function requestReconciliation(state: ControllerState) {
  state.reconciliation.requested = true;
}

function focusIntentForRemoval(
  state: ControllerState,
  tabId: number,
  removedWasAnchor: boolean,
  activationsAlreadyObserved = 0
): FocusIntent {
  if (removedWasAnchor || !isInteger(state.anchorTabId)) {
    return {
      kind: ControllerEffectKind.RECOVER_FOCUSED_ANCHOR,
      causeRemovedTabId: tabId,
      activationRevision: state.activationRevision,
      maxActivationRevision:
        state.activationRevision + Math.max(0, 1 - activationsAlreadyObserved),
      fallbackUsed: removedWasAnchor,
    };
  }

  return {
    kind: ControllerEffectKind.FOCUS_KNOWN_ANCHOR,
    tabId: state.anchorTabId,
    causeRemovedTabId: tabId,
    activationRevision: state.activationRevision,
    fallbackUsed: false,
  };
}

function startFocusIntent(state: ControllerState, effects: ControllerEffect[], intent: FocusIntent) {
  const operationId = takeOperationId(state);
  state.focusOperation = { operationId, ...intent };
  effects.push({ operationId, ...intent });
}

function queueOrStartFocus(state: ControllerState, effects: ControllerEffect[], intent: FocusIntent) {
  if (state.focusOperation) {
    state.pendingFocusIntent = intent;
    return;
  }

  startFocusIntent(state, effects, intent);
}

function maybeStartFocus(state: ControllerState, effects: ControllerEffect[]) {
  const pending = state.pendingFocusIntent;
  if (!pending || state.focusOperation || state.reconciliation.operation) return;

  state.pendingFocusIntent = null;
  if (pending.activationRevision !== state.activationRevision) return;
  startFocusIntent(state, effects, pending);
}

function supersedeReconciliationForFocus(state: ControllerState) {
  if (!state.reconciliation.operation) return;
  state.reconciliation.operation = null;
  state.reconciliation.requested = true;
}

function maybeStartColdRemovalRecovery(state: ControllerState, effects: ControllerEffect[]) {
  const pending = state.pendingColdRemoval;
  if (
    state.phase !== ControllerPhase.READY ||
    !pending?.hintMatched ||
    pending.activationsAfterRemoval > 1
  ) {
    return;
  }

  state.pendingColdRemoval = null;
  requestReconciliation(state);
  supersedeReconciliationForFocus(state);
  queueOrStartFocus(
    state,
    effects,
    focusIntentForRemoval(
      state,
      pending.tabId,
      pending.removedWasAnchor,
      pending.activationsAfterRemoval
    )
  );
}

function maybeStartReconciliation(state: ControllerState, effects: ControllerEffect[]) {
  if (
    state.phase !== ControllerPhase.READY ||
    state.focusOperation ||
    state.pendingFocusIntent ||
    state.reconciliation.operation ||
    !state.reconciliation.requested
  ) {
    return;
  }

  const operationId = takeOperationId(state);
  state.reconciliation.requested = false;
  state.reconciliation.operation = {
    operationId,
    startedRevision: state.eventRevision,
  };
  effects.push({
    kind: ControllerEffectKind.RUN_RECONCILIATION,
    operationId,
    startedRevision: state.eventRevision,
  });
}

function closeController(state: ControllerState) {
  state.phase = ControllerPhase.CLOSED;
  state.activeTabId = null;
  state.anchorTabId = null;
  state.pendingColdRemoval = null;
  state.focusOperation = null;
  state.pendingFocusIntent = null;
  state.reconciliation.requested = false;
  state.reconciliation.operation = null;
}

function noteExternalEvent(state: ControllerState) {
  state.eventRevision += 1;
}

function handleStructuralEvent(state: ControllerState, event: StructuralEvent) {
  noteExternalEvent(state);

  if (
    event.kind === ControllerEventKind.TAB_UPDATED &&
    event.tabId === state.anchorTabId &&
    event.anchorStatus === "not-anchor"
  ) {
    state.anchorTabId = null;
  }

  if (event.kind === ControllerEventKind.TAB_DETACHED) {
    if (event.tabId === state.activeTabId) state.activeTabId = null;
    if (event.tabId === state.anchorTabId) state.anchorTabId = null;
  }

  requestReconciliation(state);
}

function assertOutcome(outcome: MutationKind) {
  if (!OUTCOMES.has(outcome)) {
    throw new Error(`Unknown mutation outcome: ${outcome}`);
  }
}

function handleFocusCompleted(state: ControllerState, event: FocusCompleted, effects: ControllerEffect[]) {
  const operation = state.focusOperation;
  if (!operation || operation.operationId !== event.operationId) return;
  assertOutcome(event.outcome);

  state.focusOperation = null;

  const completionIsStale =
    operation.activationRevision !== state.activationRevision;

  if (completionIsStale) {
    maybeStartFocus(state, effects);
    maybeStartReconciliation(state, effects);
    return;
  }

  if (event.outcome === MutationOutcomeKind.WINDOW_GONE) {
    closeController(state);
    return;
  }

  if (
    event.outcome === MutationOutcomeKind.TAB_GONE &&
    isInteger(operation.tabId) &&
    state.anchorTabId === operation.tabId
  ) {
    state.anchorTabId = null;
  }

  if (
    event.outcome === MutationOutcomeKind.TAB_GONE &&
    operation.kind === ControllerEffectKind.FOCUS_KNOWN_ANCHOR &&
    !operation.fallbackUsed
  ) {
    const latestCauseRemovedTabId =
      state.pendingFocusIntent?.causeRemovedTabId ?? operation.causeRemovedTabId;
    state.pendingFocusIntent = {
      kind: ControllerEffectKind.RECOVER_FOCUSED_ANCHOR,
      causeRemovedTabId: latestCauseRemovedTabId,
      activationRevision: state.activationRevision,
      maxActivationRevision: state.activationRevision + 1,
      fallbackUsed: true,
    };
  }

  if (event.outcome !== MutationOutcomeKind.SUCCESS) {
    requestReconciliation(state);
  }

  maybeStartFocus(state, effects);
  maybeStartReconciliation(state, effects);
}

function handleReconcileCompleted(state: ControllerState, event: ReconcileCompleted, effects: ControllerEffect[]) {
  const operation = state.reconciliation.operation;
  if (!operation || operation.operationId !== event.operationId) return;
  assertOutcome(event.outcome);

  state.reconciliation.operation = null;

  const completionIsCurrent =
    operation.startedRevision === state.eventRevision;

  if (!completionIsCurrent) {
    maybeStartFocus(state, effects);
    maybeStartReconciliation(state, effects);
    return;
  }

  if (event.outcome === MutationOutcomeKind.WINDOW_GONE) {
    closeController(state);
    return;
  }

  if (
    event.outcome === MutationOutcomeKind.SUCCESS &&
    Object.prototype.hasOwnProperty.call(event, "anchorTabId")
  ) {
    state.anchorTabId = isInteger(event.anchorTabId)
      ? event.anchorTabId
      : null;
  }

  if (
    event.outcome === MutationOutcomeKind.TRANSIENT_EXHAUSTED ||
    event.outcome === MutationOutcomeKind.TAB_GONE
  ) {
    effects.push({
      kind: ControllerEffectKind.SCHEDULE_RECONCILIATION,
      originatingOperationId: event.operationId,
      reason: event.outcome,
    });
  }

  maybeStartFocus(state, effects);
  maybeStartReconciliation(state, effects);
}

export function reduceWindowController(previousState: ControllerState, event: ControllerEvent): Transition {
  const state = cloneState(previousState);
  const effects: ControllerEffect[] = [];

  if (state.phase === ControllerPhase.CLOSED) {
    return { state, effects };
  }

  switch (event.kind) {
    case ControllerEventKind.BOOTSTRAP_SEEDED: {
      const seedIsFresh = event.observedRevision === state.eventRevision;
      state.phase = ControllerPhase.READY;
      if (seedIsFresh) {
        state.activeTabId = isInteger(event.activeTabId)
          ? event.activeTabId
          : null;
        state.anchorTabId = isInteger(event.anchorTabId)
          ? event.anchorTabId
          : null;
      }
      requestReconciliation(state);
      maybeStartColdRemovalRecovery(state, effects);
      maybeStartReconciliation(state, effects);
      break;
    }

    case ControllerEventKind.COLD_REMOVAL_HINT:
      if (state.pendingColdRemoval?.tabId === event.tabId) {
        if (event.matches === false) {
          state.pendingColdRemoval = null;
        } else if (state.pendingColdRemoval.activationsAfterRemoval <= 1) {
          state.pendingColdRemoval.hintMatched = true;
        }
      }
      maybeStartColdRemovalRecovery(state, effects);
      maybeStartReconciliation(state, effects);
      break;

    case ControllerEventKind.TAB_ACTIVATED:
      noteExternalEvent(state);
      state.activationRevision += 1;
      state.activeTabId = event.tabId;
      if (state.pendingColdRemoval) {
        state.pendingColdRemoval.activationsAfterRemoval += 1;
        if (state.pendingColdRemoval.activationsAfterRemoval > 1) {
          state.pendingColdRemoval = null;
        }
      }
      if (state.reconciliation.operation) requestReconciliation(state);
      state.pendingFocusIntent = null;
      break;

    case ControllerEventKind.TAB_REMOVED: {
      noteExternalEvent(state);
      if (event.isWindowClosing) break;

      const removedWasActive = state.activeTabId === event.tabId;
      const removedWasAnchor = state.anchorTabId === event.tabId;
      const activeWasUnknown = !isInteger(state.activeTabId);
      const seedOnlyIdentityMayPostdateRemoval =
        state.phase === ControllerPhase.READY &&
        state.activationRevision === 0 &&
        !removedWasActive &&
        event.observedBackgroundAtBootstrap !== true;

      if (
        (state.phase === ControllerPhase.UNSEEDED &&
          (removedWasActive || activeWasUnknown)) ||
        seedOnlyIdentityMayPostdateRemoval
      ) {
        state.pendingColdRemoval = {
          tabId: event.tabId,
          removedWasAnchor,
          activationRevisionAtRemoval: state.activationRevision,
          activationsAfterRemoval: 0,
          hintMatched: removedWasActive,
        };
      }

      if (removedWasActive) state.activeTabId = null;
      if (removedWasAnchor) state.anchorTabId = null;
      requestReconciliation(state);

      if (state.phase === ControllerPhase.READY && removedWasActive) {
        supersedeReconciliationForFocus(state);
        queueOrStartFocus(
          state,
          effects,
          focusIntentForRemoval(state, event.tabId, removedWasAnchor)
        );
      }

      maybeStartReconciliation(state, effects);
      break;
    }

    case ControllerEventKind.TAB_REPLACED: {
      noteExternalEvent(state);
      // Replacement is not a close. Migrate known active identity without
      // producing an active-close focus intent or trusting the old anchor.
      const activeChanged = state.activeTabId === event.removedTabId ||
        (event.observedActive === true && state.activeTabId !== event.addedTabId);
      if (activeChanged) {
        state.activeTabId = event.addedTabId;
        state.activationRevision += 1;
      }
      if (state.anchorTabId === event.removedTabId) state.anchorTabId = null;
      if (activeChanged || state.pendingColdRemoval?.tabId === event.removedTabId) {
        state.pendingColdRemoval = null;
      }
      const affected = (intent: FocusIntent | null) => intent !== null &&
        (activeChanged || intent.tabId === event.removedTabId ||
          intent.causeRemovedTabId === event.removedTabId);
      // No stale focus fallback may be initiated by a replaced identity.
      // Already-issued Chrome API calls cannot be retracted.
      if (affected(state.focusOperation)) state.focusOperation = null;
      if (affected(state.pendingFocusIntent)) state.pendingFocusIntent = null;
      requestReconciliation(state);
      maybeStartFocus(state, effects);
      maybeStartReconciliation(state, effects);
      break;
    }

    case ControllerEventKind.TAB_CREATED:
    case ControllerEventKind.TAB_UPDATED:
    case ControllerEventKind.TAB_MOVED:
    case ControllerEventKind.TAB_DETACHED:
    case ControllerEventKind.TAB_ATTACHED:
      handleStructuralEvent(state, event);
      maybeStartReconciliation(state, effects);
      break;

    case ControllerEventKind.RECONCILIATION_REQUESTED:
      requestReconciliation(state);
      maybeStartReconciliation(state, effects);
      break;

    case ControllerEventKind.FOCUS_COMPLETED:
      handleFocusCompleted(state, event, effects);
      break;

    case ControllerEventKind.RECONCILE_COMPLETED:
      handleReconcileCompleted(state, event, effects);
      break;

    case ControllerEventKind.WINDOW_REMOVED:
      closeController(state);
      break;

    default:
      throw new Error(`Unknown controller event: ${(event as { kind: unknown }).kind}`);
  }

  return { state, effects };
}

export function isStructuralControllerEvent(kind: ControllerKind) {
  return STRUCTURAL_EVENTS.has(kind);
}
