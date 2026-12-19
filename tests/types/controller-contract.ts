import type { ControllerEvent, FocusOperation } from "../../src/window-controller-contract.js";
import type { ReconcilePlan } from "../../src/reconcile-plan.js";
import type { MutationResult } from "../../src/tab-mutation-policy.js";

// A compiler regression test: these invalid combinations must stay rejected.
// @ts-expect-error an activation event requires its tab identifier
export const missingTab: ControllerEvent = { kind: "TabActivated" };
// @ts-expect-error a known-anchor focus must specify the target tab
export const missingFocusTarget: FocusOperation = { kind: "FocusKnownAnchor", operationId: 1, causeRemovedTabId: 2, activationRevision: 1, fallbackUsed: false };
// @ts-expect-error duplicate cleanup requires the duplicate identifiers
export const incompletePlan: ReconcilePlan = { kind: "RemoveDuplicateAnchors", survivorTabId: 1 };
// @ts-expect-error a successful mutation carries its result
export const incompleteSuccess: MutationResult<number> = { kind: "success", attempts: 1 };

export const validActivation: ControllerEvent = { kind: "TabActivated", tabId: 2 };
export const validSuccess: MutationResult<number> = { kind: "success", attempts: 1, value: 2 };
