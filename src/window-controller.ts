import { isInteger } from "./constants.js";
import {
  ControllerPhase,
  createWindowControllerState,
  reduceWindowController,
  type ControllerState,
  type ControllerEvent,
  type FocusOperation,
  type ReconcileEffect,
} from "./window-controller-contract.js";
import {
  createWindowControllerEffectRunner,
  DEFAULT_RECONCILIATION_SCHEDULE_DELAY_MS,
  type EffectAdapter,
  type Schedule,
} from "./window-controller-effects.js";

export { DEFAULT_RECONCILIATION_SCHEDULE_DELAY_MS };

function cloneControllerState(state: ControllerState) {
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

/**
 * Production state owner for one normal Chrome window. It delegates every
 * transition to the canonical pure reducer and every Chrome-facing effect to
 * the dedicated effect runner.
 */
export function createWindowController({
  windowId,
  adapter,
  schedule,
  scheduleDelayMs = DEFAULT_RECONCILIATION_SCHEDULE_DELAY_MS,
}: { windowId: number; adapter: EffectAdapter; schedule?: Schedule; scheduleDelayMs?: number }) {
  if (!isInteger(windowId)) {
    throw new TypeError("WindowController requires an integer windowId");
  }

  let state = createWindowControllerState();

  function ownsFocusOperation(effect: FocusOperation) {
    const operation = state.focusOperation;
    const maxActivationRevision = isInteger(
      operation?.maxActivationRevision
    )
      ? operation.maxActivationRevision
      : operation?.activationRevision;
    return (
      state.phase !== ControllerPhase.CLOSED &&
      operation?.operationId === effect.operationId &&
      operation?.kind === effect.kind &&
      maxActivationRevision !== undefined &&
      state.activationRevision <= maxActivationRevision
    );
  }

  function captureFocusRetryGuard(effect: FocusOperation) {
    const activationRevision = state.activationRevision;
    // Chrome does not identify whether onActivated was automatic or deliberate.
    // Once the initial update has failed, prefer the newer observed focus.
    return () => ownsFocusOperation(effect) && state.activationRevision === activationRevision;
  }

  function ownsReconciliationOperation(effect: ReconcileEffect) {
    const operation = state.reconciliation.operation;
    return (
      state.phase !== ControllerPhase.CLOSED &&
      operation?.operationId === effect.operationId &&
      operation.startedRevision === effect.startedRevision &&
      operation.startedRevision === state.eventRevision
    );
  }

  let effectRunner: ReturnType<typeof createWindowControllerEffectRunner>;

  function dispatchInternal(event: ControllerEvent) {
    const result = reduceWindowController(state, event);
    state = result.state;

    if (state.phase === ControllerPhase.CLOSED) {
      effectRunner.close();
    }

    for (const effect of result.effects) {
      effectRunner.run(effect);
    }

    return {
      state: cloneControllerState(state),
      effects: result.effects.map((effect) => ({ ...effect })),
    };
  }

  effectRunner = createWindowControllerEffectRunner({
    windowId,
    adapter,
    ownsFocusOperation,
    captureFocusRetryGuard,
    ownsReconciliationOperation,
    isControllerReady: () => state.phase === ControllerPhase.READY,
    dispatchEvent: dispatchInternal,
    ...(schedule ? { schedule } : {}),
    scheduleDelayMs,
  });

  return Object.freeze({
    windowId,
    dispatch(event: ControllerEvent) {
      return dispatchInternal(event);
    },
    getState() {
      return cloneControllerState(state);
    },
  });
}
