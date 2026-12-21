import { NORMAL_WINDOW_TYPE } from "./constants.js";

export const ReconcilePlanKind = Object.freeze({
  NO_OP: "NoOp",
  CREATE_ANCHOR: "CreateAnchor",
  REMOVE_DUPLICATE_ANCHORS: "RemoveDuplicateAnchors",
  MOVE_ANCHOR_RIGHT: "MoveAnchorRight",
  REMOVE_DUPLICATES_THEN_MOVE: "RemoveDuplicatesThenMove",
});

export interface ReconcileTabSnapshot {
  id: number;
  index: number;
  isAnchor: boolean;
  // Only affirmative freshness evidence permits destructive cleanup.
  removable?: boolean;
  preferred?: boolean;
}

export interface ReconcileWindowSnapshot {
  windowType: string;
  tabs: ReconcileTabSnapshot[];
}

export type ReconcilePlan =
  | { kind: "NoOp"; reason: "non-normal-window"; survivorTabId?: never; duplicateTabIds?: never }
  | { kind: "NoOp"; reason: "already-valid"; survivorTabId: number; duplicateTabIds?: never }
  | { kind: "CreateAnchor"; position: "rightmost"; survivorTabId?: never; duplicateTabIds?: never }
  | { kind: "RemoveDuplicateAnchors"; survivorTabId: number; duplicateTabIds: number[] }
  | { kind: "MoveAnchorRight"; survivorTabId: number; duplicateTabIds?: never }
  | { kind: "RemoveDuplicatesThenMove"; survivorTabId: number; duplicateTabIds: number[] };

function compareTabPosition(left: ReconcileTabSnapshot, right: ReconcileTabSnapshot) {
  return left.index - right.index || left.id - right.id;
}

/**
 * Computes the structural anchor repair required for a validated window/tab
 * snapshot. The planner is intentionally Chrome-free: callers classify tabs
 * and validate the live snapshot before invoking it, then translate the plan
 * into platform effects elsewhere.
 *
 * @param {ReconcileWindowSnapshot} snapshot
 * @returns {ReconcilePlan}
 */
export function planReconciliation(snapshot: ReconcileWindowSnapshot): ReconcilePlan {
  if (snapshot.windowType !== NORMAL_WINDOW_TYPE) {
    return {
      kind: ReconcilePlanKind.NO_OP,
      reason: "non-normal-window",
    };
  }

  const orderedTabs = [...snapshot.tabs].sort(compareTabPosition);
  const anchorTabs = orderedTabs.filter((tab) => tab.isAnchor);

  const rightmostAnchor = anchorTabs.at(-1);
  const rightmostTab = orderedTabs.at(-1);
  if (!rightmostAnchor || !rightmostTab) {
    return {
      kind: ReconcilePlanKind.CREATE_ANCHOR,
      position: "rightmost",
    };
  }

  // Prefer an explicitly returned tab; otherwise retain a protected NTP
  // rather than a disposable one. The rightmost candidate breaks ties.
  const retained = anchorTabs.filter((tab) => tab.removable !== true);
  const preferred = retained.filter((tab) => tab.preferred === true);
  const survivor = preferred.at(-1) ?? retained.at(-1) ?? rightmostAnchor;
  const duplicateTabIds = anchorTabs
    .filter((tab) => tab.id !== survivor.id && tab.removable === true)
    .map((tab) => tab.id);
  const mustMoveRight = survivor.index !== rightmostTab.index;

  if (duplicateTabIds.length > 0 && mustMoveRight) {
    return {
      kind: ReconcilePlanKind.REMOVE_DUPLICATES_THEN_MOVE,
      survivorTabId: survivor.id,
      duplicateTabIds,
    };
  }

  if (duplicateTabIds.length > 0) {
    return {
      kind: ReconcilePlanKind.REMOVE_DUPLICATE_ANCHORS,
      survivorTabId: survivor.id,
      duplicateTabIds,
    };
  }

  if (mustMoveRight) {
    return {
      kind: ReconcilePlanKind.MOVE_ANCHOR_RIGHT,
      survivorTabId: survivor.id,
    };
  }

  return {
    kind: ReconcilePlanKind.NO_OP,
    reason: "already-valid",
    survivorTabId: survivor.id,
  };
}
