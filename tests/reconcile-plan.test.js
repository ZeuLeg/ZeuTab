import { describe, expect, test } from "vitest";
import {
  planReconciliation,
  ReconcilePlanKind,
} from "../dist/src/reconcile-plan.js";

function tab(id, index, isAnchor = false) {
  return { id, index, isAnchor, removable: isAnchor };
}

function snapshot(tabs, windowType = "normal") {
  return { windowType, tabs };
}

function createSeededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function shuffle(items, random) {
  const result = [...items];
  for (let index = result.length - 1; index > 0; index -= 1) {
    const target = Math.floor(random() * (index + 1));
    [result[index], result[target]] = [result[target], result[index]];
  }
  return result;
}

function generatedSnapshots(seed, count) {
  const random = createSeededRandom(seed);
  const generated = [];

  for (let sample = 0; sample < count; sample += 1) {
    const tabCount = Math.floor(random() * 9);
    const tabs = Array.from({ length: tabCount }, (_, index) => ({
      id: sample * 100 + index + 1,
      index,
      isAnchor: random() < 0.38,
    })).map(tab => ({ ...tab, removable: tab.isAnchor }));
    generated.push(
      snapshot(
        shuffle(tabs, random),
        random() < 0.8 ? "normal" : "popup"
      )
    );
  }

  return generated;
}

function referencedTabIds(plan) {
  return [
    ...(Number.isInteger(plan.survivorTabId) ? [plan.survivorTabId] : []),
    ...(plan.duplicateTabIds ?? []),
  ];
}

const GENERATED_SEED = 0x13c0ffee;

describe("planReconciliation", () => {
  test("plans NoOp for an already valid normal window", () => {
    expect(
      planReconciliation(
        snapshot([tab(10, 0), tab(11, 1), tab(12, 2, true)])
      )
    ).toEqual({
      kind: ReconcilePlanKind.NO_OP,
      reason: "already-valid",
      survivorTabId: 12,
    });
  });

  test("planning an already converged snapshot is idempotent", () => {
    const converged = snapshot([tab(3, 0), tab(4, 1, true)]);
    const first = planReconciliation(converged);
    const second = planReconciliation(converged);

    expect(first).toEqual(second);
    expect(first.kind).toBe(ReconcilePlanKind.NO_OP);
  });

  test("creates an anchor when the validated window snapshot has no tabs", () => {
    expect(planReconciliation(snapshot([]))).toEqual({
      kind: ReconcilePlanKind.CREATE_ANCHOR,
      position: "rightmost",
    });
  });

  test("creates exactly one rightmost anchor intent when no anchor exists", () => {
    expect(planReconciliation(snapshot([tab(1, 0), tab(2, 1)]))).toEqual({
      kind: ReconcilePlanKind.CREATE_ANCHOR,
      position: "rightmost",
    });
  });

  test("selects the rightmost existing anchor as survivor independent of input order", () => {
    expect(
      planReconciliation(
        snapshot([
          tab(30, 2, true),
          tab(10, 0, true),
          tab(40, 3),
          tab(20, 1, true),
        ])
      )
    ).toEqual({
      kind: ReconcilePlanKind.REMOVE_DUPLICATES_THEN_MOVE,
      survivorTabId: 30,
      duplicateTabIds: [10, 20],
    });
  });

  test("duplicate removal never targets the selected survivor", () => {
    const plan = planReconciliation(
      snapshot([tab(1, 0, true), tab(2, 1), tab(3, 2, true)])
    );

    expect(plan).toEqual({
      kind: ReconcilePlanKind.REMOVE_DUPLICATE_ANCHORS,
      survivorTabId: 3,
      duplicateTabIds: [1],
    });
    expect(plan.duplicateTabIds).not.toContain(plan.survivorTabId);
  });

  test("moves a surviving anchor right when a non-anchor is to its right", () => {
    expect(
      planReconciliation(snapshot([tab(1, 0), tab(2, 1, true), tab(3, 2)]))
    ).toEqual({
      kind: ReconcilePlanKind.MOVE_ANCHOR_RIGHT,
      survivorTabId: 2,
    });
  });

  test("represents duplicate removal and move together deterministically", () => {
    expect(
      planReconciliation(
        snapshot([
          tab(5, 4),
          tab(2, 1, true),
          tab(1, 0, true),
          tab(4, 3),
          tab(3, 2, true),
        ])
      )
    ).toEqual({
      kind: ReconcilePlanKind.REMOVE_DUPLICATES_THEN_MOVE,
      survivorTabId: 3,
      duplicateTabIds: [1, 2],
    });
  });

  test.each(["popup", "app", "devtools"])(
    "plans no structural mutations for a %s window",
    (windowType) => {
      expect(
        planReconciliation(
          snapshot([tab(1, 0, true), tab(2, 1, true)], windowType)
        )
      ).toEqual({
        kind: ReconcilePlanKind.NO_OP,
        reason: "non-normal-window",
      });
    }
  );

  test("seeded generated snapshots never produce contradictory actions or invalid tab IDs", () => {
    const snapshots = generatedSnapshots(GENERATED_SEED, 1000);

    for (const [sampleIndex, generated] of snapshots.entries()) {
      const plan = planReconciliation(generated);

      try {
        const existingIds = new Set(generated.tabs.map((item) => item.id));
        const anchors = generated.tabs.filter((item) => item.isAnchor);

        for (const referencedId of referencedTabIds(plan)) {
          expect(existingIds.has(referencedId)).toBe(true);
        }

        if (plan.kind === ReconcilePlanKind.CREATE_ANCHOR) {
          expect(generated.windowType).toBe("normal");
          expect(anchors).toHaveLength(0);
          expect(referencedTabIds(plan)).toHaveLength(0);
          continue;
        }

        if (generated.windowType !== "normal") {
          expect(plan.kind).toBe(ReconcilePlanKind.NO_OP);
          expect(referencedTabIds(plan)).toHaveLength(0);
          continue;
        }

        expect(anchors.length).toBeGreaterThan(0);
        const rightmostAnchor = anchors.reduce((rightmost, current) =>
          current.index > rightmost.index ? current : rightmost
        );
        expect(plan.survivorTabId).toBe(rightmostAnchor.id);

        const duplicateIds = plan.duplicateTabIds ?? [];
        expect(new Set(duplicateIds).size).toBe(duplicateIds.length);
        expect(duplicateIds).not.toContain(plan.survivorTabId);
        for (const duplicateId of duplicateIds) {
          expect(anchors.some((anchor) => anchor.id === duplicateId)).toBe(true);
        }

        const hasDuplicateRemoval = duplicateIds.length > 0;
        const rightmostIndex = Math.max(
          ...generated.tabs.map((item) => item.index)
        );
        const needsMove = rightmostAnchor.index !== rightmostIndex;

        expect(hasDuplicateRemoval).toBe(anchors.length > 1);
        expect(
          plan.kind === ReconcilePlanKind.MOVE_ANCHOR_RIGHT ||
            plan.kind === ReconcilePlanKind.REMOVE_DUPLICATES_THEN_MOVE
        ).toBe(needsMove);
        expect(
          plan.kind === ReconcilePlanKind.REMOVE_DUPLICATE_ANCHORS ||
            plan.kind === ReconcilePlanKind.REMOVE_DUPLICATES_THEN_MOVE
        ).toBe(hasDuplicateRemoval);
      } catch (error) {
        error.message = [
          `Generated reconciliation counterexample (seed=0x${GENERATED_SEED.toString(16)}, sample=${sampleIndex})`,
          `snapshot=${JSON.stringify(generated)}`,
          `plan=${JSON.stringify(plan)}`,
          error.message,
        ].join("\n");
        throw error;
      }
    }
  });
});

describe("history-safe anchor selection", () => {
  test("a returned New Tab replaces a disposable rightmost anchor", () => {
    expect(planReconciliation(snapshot([
      { ...tab(1, 0, true), removable: false, preferred: true },
      tab(2, 1),
      tab(3, 2, true),
    ]))).toEqual({ kind: ReconcilePlanKind.REMOVE_DUPLICATES_THEN_MOVE, survivorTabId: 1, duplicateTabIds: [3] });
  });
  test("preserves both history-bearing New Tabs and moves only the preferred one", () => {
    expect(planReconciliation(snapshot([
      { ...tab(1, 0, true), removable: false, preferred: true },
      { ...tab(2, 1, true), removable: false },
    ]))).toEqual({ kind: ReconcilePlanKind.MOVE_ANCHOR_RIGHT, survivorTabId: 1 });
  });
  test("unknown history is fail-closed, including snapshots without provenance", () => {
    expect(planReconciliation(snapshot([
      { id: 1, index: 0, isAnchor: true },
      { id: 2, index: 1, isAnchor: true },
    ]))).toEqual({ kind: ReconcilePlanKind.NO_OP, reason: "already-valid", survivorTabId: 2 });
  });
});
