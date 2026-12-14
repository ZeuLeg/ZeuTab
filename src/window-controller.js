import {
  ControllerPhase,
  createWindowControllerState,
  reduceWindowController,
} from "./window-controller-contract.js";
import {
  createWindowControllerEffectRunner,
  DEFAULT_RECONCILIATION_SCHEDULE_DELAY_MS,
} from "./window-controller-effects.js";

export { DEFAULT_RECONCILIATION_SCHEDULE_DELAY_MS };

function cloneControllerState(state) {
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
}) {
  if (!Number.isInteger(windowId)) {
    throw new TypeError("WindowController requires an integer windowId");
  }

  let state = createWindowControllerState();

  function ownsFocusOperation(effect) {
    const operation = state.focusOperation;
    const maxActivationRevision = Number.isInteger(
      operation?.maxActivationRevision
    )
      ? operation.maxActivationRevision
      : operation?.activationRevision;
    return (
      state.phase !== ControllerPhase.CLOSED &&
      operation?.operationId === effect.operationId &&
      operation?.kind === effect.kind &&
      state.activationRevision <= maxActivationRevision
    );
  }

  function ownsReconciliationOperation(effect) {
    const operation = state.reconciliation.operation;
    return (
      state.phase !== ControllerPhase.CLOSED &&
      operation?.operationId === effect.operationId &&
      operation.startedRevision === effect.startedRevision &&
      operation.startedRevision === state.eventRevision
    );
  }

  let effectRunner;

  function dispatchInternal(event) {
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
    ownsReconciliationOperation,
    isControllerReady: () => state.phase === ControllerPhase.READY,
    dispatchEvent: dispatchInternal,
    ...(schedule ? { schedule } : {}),
    scheduleDelayMs,
  });

  return Object.freeze({
    windowId,
    dispatch(event) {
      return dispatchInternal(event);
    },
    getState() {
      return cloneControllerState(state);
    },
  });
}
