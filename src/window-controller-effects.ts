import { isInteger } from "./constants.js";
import type { ChromeAdapter } from "./chrome-adapter.js";
import { planReconciliation, ReconcilePlanKind, type ReconcilePlan, type ReconcileWindowSnapshot } from "./reconcile-plan.js";
import { MutationOutcomeKind, type MutationKind } from "./tab-mutation-policy.js";
import {
  ControllerEffectKind,
  ControllerEventKind,
  type ControllerEffect,
  type ControllerEvent,
  type FocusOperation,
  type ReconcileEffect,
  type ScheduleEffect,
  type ReconcileCompleted,
} from "./window-controller-contract.js";

export const DEFAULT_RECONCILIATION_SCHEDULE_DELAY_MS = 100;

export type Schedule = (callback: () => void, delayMs: number) => (() => void) | void;
export type EffectAdapter = Pick<ChromeAdapter, "readWindowSnapshot" | "createRightmostAnchor" | "activateTab" | "moveTabRight" | "removeTabs">;
interface EffectRunnerOptions {
  windowId: number;
  adapter: EffectAdapter;
  ownsFocusOperation: (effect: FocusOperation) => boolean;
  captureFocusRetryGuard: (effect: FocusOperation) => () => boolean;
  ownsReconciliationOperation: (effect: ReconcileEffect) => boolean;
  isControllerReady: () => boolean;
  dispatchEvent: (event: ControllerEvent) => unknown;
  schedule?: Schedule;
  scheduleDelayMs?: number;
}
type Abandoned = { abandoned: true; kind?: never; mutated?: never; anchorTabId?: never };
type PlanResult = Abandoned | { abandoned?: false; kind: MutationKind; mutated: boolean };
type Validation = Abandoned | { abandoned?: false; kind: MutationKind; anchorTabId?: number };

const OUTCOME_KINDS = new Set(Object.values(MutationOutcomeKind));

function defaultSchedule(callback: () => void, delayMs: number) {
  const timerId = setTimeout(callback, delayMs);
  return () => clearTimeout(timerId);
}

function outcomeKind(result: { kind: MutationKind } | undefined): MutationKind {
  return result && OUTCOME_KINDS.has(result.kind)
    ? result.kind
    : MutationOutcomeKind.FATAL;
}

function validatedAnchorResult(snapshot: ReconcileWindowSnapshot): Validation {
  const plan = planReconciliation(snapshot);
  if (
    plan.kind === ReconcilePlanKind.NO_OP &&
    plan.reason === "already-valid" &&
    isInteger(plan.survivorTabId)
  ) {
    return {
      kind: MutationOutcomeKind.SUCCESS,
      anchorTabId: plan.survivorTabId,
    };
  }

  if (plan.kind === ReconcilePlanKind.NO_OP) {
    return { kind: MutationOutcomeKind.FATAL };
  }

  // A successful mutation can be invalidated by later live Chrome changes
  // before validation. Do not report structural success without a validated
  // rightmost anchor; let bounded recovery converge from the newer live state.
  return { kind: MutationOutcomeKind.TAB_GONE };
}

function excludeKnownRemovedAnchor(snapshot: ReconcileWindowSnapshot, removedTabId: number) {
  if (!isInteger(removedTabId)) return snapshot;
  return {
    ...snapshot,
    tabs: snapshot.tabs.map((tab) =>
      tab.id === removedTabId ? { ...tab, isAnchor: false } : tab
    ),
  };
}

/**
 * Executes Chrome-free WindowController effects against the production adapter.
 * Controller policy remains in the canonical reducer; this runner owns only
 * bounded effect execution, cooperative ownership checks, result normalization,
 * and bounded scheduling.
 */
export function createWindowControllerEffectRunner({
  windowId,
  adapter,
  ownsFocusOperation,
  captureFocusRetryGuard,
  ownsReconciliationOperation,
  isControllerReady,
  dispatchEvent,
  schedule = defaultSchedule,
  scheduleDelayMs = DEFAULT_RECONCILIATION_SCHEDULE_DELAY_MS,
}: EffectRunnerOptions) {
  if (!isInteger(windowId)) {
    throw new TypeError("WindowController effect runner requires an integer windowId");
  }
  if (!adapter || typeof adapter !== "object") {
    throw new TypeError("WindowController effect runner requires a Chrome adapter");
  }
  for (const method of [
    "readWindowSnapshot",
    "createRightmostAnchor",
    "activateTab",
    "moveTabRight",
    "removeTabs",
  ] as const) {
    if (typeof adapter[method] !== "function") {
      throw new TypeError(`WindowController adapter is missing ${method}()`);
    }
  }
  for (const [name, callback] of Object.entries({
    ownsFocusOperation,
    captureFocusRetryGuard,
    ownsReconciliationOperation,
    isControllerReady,
    dispatchEvent,
    schedule,
  })) {
    if (typeof callback !== "function") {
      throw new TypeError(`WindowController effect runner requires ${name}()`);
    }
  }
  if (!Number.isFinite(scheduleDelayMs) || scheduleDelayMs < 0) {
    throw new TypeError(
      "WindowController scheduleDelayMs must be a non-negative number"
    );
  }

  let scheduleToken = 0;
  let cancelScheduled: (() => void) | null = null;
  let scheduledRecoveryPending = false;
  const autoScheduledReconcileOperations = new Set<number>();

  function invalidateScheduledReconciliation() {
    scheduleToken += 1;
    if (cancelScheduled) {
      cancelScheduled();
      cancelScheduled = null;
    }
  }

  function completeFocus(effect: FocusOperation, kind: MutationKind) {
    dispatchEvent({
      kind: ControllerEventKind.FOCUS_COMPLETED,
      operationId: effect.operationId,
      outcome: kind,
    });
  }

  function completeReconciliation(effect: ReconcileEffect, kind: MutationKind, anchorTabId?: number) {
    const event: ReconcileCompleted = {
      kind: ControllerEventKind.RECONCILE_COMPLETED,
      operationId: effect.operationId,
      outcome: kind,
    };
    if (isInteger(anchorTabId)) event.anchorTabId = anchorTabId;

    // Keep auto-scheduled provenance live during reducer/effect dispatch so a
    // failure from the one automatic retry cannot schedule another timer.
    dispatchEvent(event);
    autoScheduledReconcileOperations.delete(effect.operationId);
  }

  async function applyPlan(plan: ReconcilePlan, ownsOperation: () => boolean): Promise<PlanResult> {
    switch (plan.kind) {
      case ReconcilePlanKind.NO_OP:
        return { kind: MutationOutcomeKind.SUCCESS, mutated: false };

      case ReconcilePlanKind.CREATE_ANCHOR: {
        if (!ownsOperation()) return { abandoned: true };
        const result = await adapter.createRightmostAnchor(windowId, {
          active: false,
        });
        const kind = outcomeKind(result);
        return { kind, mutated: kind === MutationOutcomeKind.SUCCESS };
      }

      case ReconcilePlanKind.REMOVE_DUPLICATE_ANCHORS: {
        if (!ownsOperation()) return { abandoned: true };
        const result = await adapter.removeTabs(windowId, plan.duplicateTabIds);
        const kind = outcomeKind(result);
        return { kind, mutated: kind === MutationOutcomeKind.SUCCESS };
      }

      case ReconcilePlanKind.MOVE_ANCHOR_RIGHT: {
        if (!ownsOperation()) return { abandoned: true };
        const result = await adapter.moveTabRight(windowId, plan.survivorTabId);
        const kind = outcomeKind(result);
        return { kind, mutated: kind === MutationOutcomeKind.SUCCESS };
      }

      case ReconcilePlanKind.REMOVE_DUPLICATES_THEN_MOVE: {
        if (!ownsOperation()) return { abandoned: true };
        const removeResult = await adapter.removeTabs(
          windowId,
          plan.duplicateTabIds
        );
        const removeKind = outcomeKind(removeResult);
        if (removeKind !== MutationOutcomeKind.SUCCESS) {
          return { kind: removeKind, mutated: false };
        }

        // The adapter's internal retry loop is already in progress once a call
        // crosses this boundary and cannot be cancelled. Ownership is therefore
        // rechecked before the second independently dispatchable mutation.
        if (!ownsOperation()) return { abandoned: true };
        const moveResult = await adapter.moveTabRight(
          windowId,
          plan.survivorTabId
        );
        const moveKind = outcomeKind(moveResult);
        return {
          kind: moveKind,
          mutated: moveKind === MutationOutcomeKind.SUCCESS,
        };
      }

      default:
        return { kind: MutationOutcomeKind.FATAL, mutated: false };
    }
  }

  async function readValidatedAnchorAfterPlan(
    initialSnapshot: ReconcileWindowSnapshot,
    planResult: PlanResult,
    ownsOperation: () => boolean,
    prepareSnapshot = (snapshot: ReconcileWindowSnapshot) => snapshot
  ): Promise<Validation> {
    if (planResult.abandoned) return { abandoned: true };
    if (planResult.kind !== MutationOutcomeKind.SUCCESS) {
      return { kind: planResult.kind };
    }

    if (!planResult.mutated) {
      return validatedAnchorResult(prepareSnapshot(initialSnapshot));
    }

    if (!ownsOperation()) return { abandoned: true };
    const finalRead = await adapter.readWindowSnapshot(windowId);
    const finalKind = outcomeKind(finalRead);
    if (finalRead?.kind !== MutationOutcomeKind.SUCCESS) {
      return { kind: finalKind };
    }

    if (!ownsOperation()) return { abandoned: true };
    return validatedAnchorResult(prepareSnapshot(finalRead.snapshot));
  }

  async function runFocusKnownAnchor(effect: Extract<FocusOperation, { kind: "FocusKnownAnchor" }>) {
    if (!ownsFocusOperation(effect)) return;

    try {
      // Keep the latency-sensitive path direct. The production adapter performs
      // tabs.update({ active: true }) and validates returned tab/window identity.
      const result = await adapter.activateTab(windowId, effect.tabId, captureFocusRetryGuard(effect));
      completeFocus(effect, outcomeKind(result));
    } catch {
      completeFocus(effect, MutationOutcomeKind.FATAL);
    }
  }

  async function runRecoverFocusedAnchor(effect: Extract<FocusOperation, { kind: "RecoverFocusedAnchor" }>) {
    if (!ownsFocusOperation(effect)) return;

    try {
      const initialRead = await adapter.readWindowSnapshot(windowId);
      const initialKind = outcomeKind(initialRead);
      if (initialRead?.kind !== MutationOutcomeKind.SUCCESS) {
        completeFocus(effect, initialKind);
        return;
      }

      const prepareRecoverySnapshot = (snapshot: ReconcileWindowSnapshot) =>
        excludeKnownRemovedAnchor(snapshot, effect.causeRemovedTabId);
      const recoverySnapshot = prepareRecoverySnapshot(initialRead.snapshot);
      const plan = planReconciliation(recoverySnapshot);
      const planResult = await applyPlan(plan, () => ownsFocusOperation(effect));
      const validation = await readValidatedAnchorAfterPlan(
        recoverySnapshot,
        planResult,
        () => ownsFocusOperation(effect),
        prepareRecoverySnapshot
      );

      if (validation.abandoned) {
        // The reducer keeps a stale focus operation until a completion arrives.
        // Canonical success releases that ownership without asserting active
        // identity; the reducer's activation revision makes the completion stale
        // for state purposes and allows requested reconciliation to continue.
        completeFocus(effect, MutationOutcomeKind.SUCCESS);
        return;
      }
      if (validation.kind !== MutationOutcomeKind.SUCCESS) {
        completeFocus(effect, validation.kind);
        return;
      }

      const anchorTabId = validation.anchorTabId;
      if (
        !isInteger(anchorTabId) ||
        anchorTabId === effect.causeRemovedTabId
      ) {
        completeFocus(effect, MutationOutcomeKind.TAB_GONE);
        return;
      }

      if (!ownsFocusOperation(effect)) {
        completeFocus(effect, MutationOutcomeKind.SUCCESS);
        return;
      }
      const activationResult = await adapter.activateTab(windowId, anchorTabId, captureFocusRetryGuard(effect));
      completeFocus(effect, outcomeKind(activationResult));
    } catch {
      completeFocus(effect, MutationOutcomeKind.FATAL);
    }
  }

  async function runReconciliation(effect: ReconcileEffect) {
    if (!ownsReconciliationOperation(effect)) return;

    try {
      const initialRead = await adapter.readWindowSnapshot(windowId);
      const initialKind = outcomeKind(initialRead);
      if (initialRead?.kind !== MutationOutcomeKind.SUCCESS) {
        completeReconciliation(effect, initialKind);
        return;
      }

      const plan = planReconciliation(initialRead.snapshot);
      const planResult = await applyPlan(plan, () =>
        ownsReconciliationOperation(effect)
      );
      const validation = await readValidatedAnchorAfterPlan(
        initialRead.snapshot,
        planResult,
        () => ownsReconciliationOperation(effect)
      );

      if (validation.abandoned) {
        // Revision-invalidated work must still release the reducer-owned slot.
        // Canonical success carries no stale anchor identity here; the reducer
        // retains any dirty bit created by the newer external evidence.
        completeReconciliation(effect, MutationOutcomeKind.SUCCESS);
        return;
      }
      completeReconciliation(
        effect,
        validation.kind,
        validation.anchorTabId
      );
    } catch {
      // A rejected promise after ownership loss must still release the reducer's
      // operation slot and any auto-retry provenance. Feed success only as a
      // stale release signal; the reducer ignores its semantics by revision.
      completeReconciliation(
        effect,
        ownsReconciliationOperation(effect)
          ? MutationOutcomeKind.FATAL
          : MutationOutcomeKind.SUCCESS
      );
    }
  }

  function scheduleReconciliation(effect: ScheduleEffect) {
    if (autoScheduledReconcileOperations.has(effect.originatingOperationId)) {
      return;
    }

    invalidateScheduledReconciliation();
    const token = scheduleToken;
    const cancel = schedule(() => {
      if (token !== scheduleToken) return;
      cancelScheduled = null;
      if (!isControllerReady()) return;

      // A focus operation may be active when the callback fires. Dispatch the
      // normal reducer request and preserve provenance until reconciliation can
      // actually start; the reducer's dirty bit performs the coalescing.
      scheduledRecoveryPending = true;
      dispatchEvent({
        kind: ControllerEventKind.RECONCILIATION_REQUESTED,
        reason: effect.reason,
      });
    }, scheduleDelayMs);

    cancelScheduled = typeof cancel === "function" ? cancel : null;
  }

  function run(effect: ControllerEffect) {
    switch (effect.kind) {
      case ControllerEffectKind.FOCUS_KNOWN_ANCHOR:
        void runFocusKnownAnchor(effect);
        break;
      case ControllerEffectKind.RECOVER_FOCUSED_ANCHOR:
        void runRecoverFocusedAnchor(effect);
        break;
      case ControllerEffectKind.RUN_RECONCILIATION:
        if (scheduledRecoveryPending) {
          autoScheduledReconcileOperations.add(effect.operationId);
          scheduledRecoveryPending = false;
        }
        invalidateScheduledReconciliation();
        void runReconciliation(effect);
        break;
      case ControllerEffectKind.SCHEDULE_RECONCILIATION:
        scheduleReconciliation(effect);
        break;
      default:
        throw new Error(`Unknown controller effect: ${(effect as { kind: unknown }).kind}`);
    }
  }

  function close() {
    scheduledRecoveryPending = false;
    autoScheduledReconcileOperations.clear();
    invalidateScheduledReconciliation();
  }

  return Object.freeze({ run, close });
}
