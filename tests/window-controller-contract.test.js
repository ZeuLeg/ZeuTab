import { describe, expect, test } from "vitest";
import {
  ControllerEffectKind,
  ControllerEventKind,
  ControllerPhase,
  createWindowControllerState,
  reduceWindowController,
} from "../dist/src/window-controller-contract.js";
import { MutationOutcomeKind } from "../dist/src/tab-mutation-policy.js";

const step = (state, event) => reduceWindowController(state, event);
const apply = (state, event) => step(state, event).state;
const kinds = (result) => result.effects.map((effect) => effect.kind);
const focusEffects = (result) =>
  result.effects.filter((effect) =>
    [
      ControllerEffectKind.FOCUS_KNOWN_ANCHOR,
      ControllerEffectKind.RECOVER_FOCUSED_ANCHOR,
    ].includes(effect.kind)
  );

function readyState({ activeTabId = 1, anchorTabId = 3 } = {}) {
  let state = createWindowControllerState();
  state = step(state, {
    kind: ControllerEventKind.BOOTSTRAP_SEEDED,
    observedRevision: 0,
    activeTabId,
    anchorTabId,
  }).state;
  return step(state, {
    kind: ControllerEventKind.RECONCILE_COMPLETED,
    operationId: state.reconciliation.operation.operationId,
    outcome: MutationOutcomeKind.SUCCESS,
    anchorTabId,
  }).state;
}

describe("WindowController executable contract", () => {
  test("replacement is structural, not an active close; stale focus completion cannot start fallback", () => {
    const state = readyState({ activeTabId: 1, anchorTabId: 3 });
    const closing = step(state, { kind: ControllerEventKind.TAB_REMOVED, tabId: 1, isWindowClosing: false });
    const oldFocus = closing.state.focusOperation;
    expect(oldFocus).not.toBeNull();
    const replacement = step(closing.state, { kind: ControllerEventKind.TAB_REPLACED, removedTabId: 3, addedTabId: 6 });
    expect(replacement.state.anchorTabId).toBeNull();
    expect(replacement.state.focusOperation).toBeNull();
    expect(focusEffects(replacement)).toEqual([]);
    const late = step(replacement.state, { kind: ControllerEventKind.FOCUS_COMPLETED, operationId: oldFocus.operationId, outcome: MutationOutcomeKind.TAB_GONE });
    expect(focusEffects(late)).toEqual([]);
    expect(late.state.pendingFocusIntent).toBeNull();
  });

  test("active close focuses the known anchor before reconciliation", () => {
    const result = step(readyState(), {
      kind: ControllerEventKind.TAB_REMOVED,
      tabId: 1,
      isWindowClosing: false,
    });
    expect(result.effects).toEqual([
      expect.objectContaining({
        kind: ControllerEffectKind.FOCUS_KNOWN_ANCHOR,
        tabId: 3,
        causeRemovedTabId: 1,
      }),
    ]);
    expect(result.state.activeTabId).toBeNull();
    expect(result.state.reconciliation.requested).toBe(true);
  });

  test("background close never steals focus", () => {
    const result = step(readyState({ activeTabId: 2 }), {
      kind: ControllerEventKind.TAB_REMOVED,
      tabId: 1,
      isWindowClosing: false,
    });
    expect(result.state.activeTabId).toBe(2);
    expect(focusEffects(result)).toEqual([]);
    expect(kinds(result)).toEqual([ControllerEffectKind.RUN_RECONCILIATION]);
  });

  test("active anchor close requests focused-anchor recovery", () => {
    const result = step(readyState({ activeTabId: 3, anchorTabId: 3 }), {
      kind: ControllerEventKind.TAB_REMOVED,
      tabId: 3,
      isWindowClosing: false,
    });
    expect(result.state.activeTabId).toBeNull();
    expect(result.state.anchorTabId).toBeNull();
    expect(result.effects[0]).toEqual(
      expect.objectContaining({
        kind: ControllerEffectKind.RECOVER_FOCUSED_ANCHOR,
        causeRemovedTabId: 3,
      })
    );
  });

  test("switch A to B then close old A preserves B", () => {
    let state = readyState();
    state = apply(state, { kind: ControllerEventKind.TAB_ACTIVATED, tabId: 2 });
    const result = step(state, {
      kind: ControllerEventKind.TAB_REMOVED,
      tabId: 1,
      isWindowClosing: false,
    });
    expect(result.state.activeTabId).toBe(2);
    expect(focusEffects(result)).toEqual([]);
  });

  test("activation-before-removal ambiguity does not guess active-close intent", () => {
    let state = readyState();
    state = apply(state, { kind: ControllerEventKind.TAB_ACTIVATED, tabId: 2 });
    const result = step(state, {
      kind: ControllerEventKind.TAB_REMOVED,
      tabId: 1,
      isWindowClosing: false,
    });
    expect(result.state.activeTabId).toBe(2);
    expect(focusEffects(result)).toEqual([]);
  });

  test("confident active close supersedes ordinary reconciliation ownership", () => {
    let state = readyState();
    let result = step(state, { kind: ControllerEventKind.RECONCILIATION_REQUESTED });
    const staleReconcileId = result.state.reconciliation.operation.operationId;
    state = result.state;

    result = step(state, {
      kind: ControllerEventKind.TAB_REMOVED,
      tabId: 1,
      isWindowClosing: false,
    });
    expect(result.effects[0]).toEqual(
      expect.objectContaining({ kind: ControllerEffectKind.FOCUS_KNOWN_ANCHOR })
    );
    expect(result.state.reconciliation.operation).toBeNull();
    expect(result.state.reconciliation.requested).toBe(true);

    const stale = step(result.state, {
      kind: ControllerEventKind.RECONCILE_COMPLETED,
      operationId: staleReconcileId,
      outcome: MutationOutcomeKind.SUCCESS,
      anchorTabId: 99,
    });
    expect(stale.state.anchorTabId).toBe(3);
    expect(stale.effects).toEqual([]);
  });

  test("repeated active closes retain only the latest pending focus intent", () => {
    let state = readyState();
    let result = step(state, {
      kind: ControllerEventKind.TAB_REMOVED,
      tabId: 1,
      isWindowClosing: false,
    });
    const firstFocusId = result.state.focusOperation.operationId;
    state = result.state;
    state = apply(state, { kind: ControllerEventKind.TAB_ACTIVATED, tabId: 2 });
    result = step(state, {
      kind: ControllerEventKind.TAB_REMOVED,
      tabId: 2,
      isWindowClosing: false,
    });
    state = result.state;
    expect(result.effects).toEqual([]);
    expect(state.pendingFocusIntent).toEqual(
      expect.objectContaining({ tabId: 3, causeRemovedTabId: 2 })
    );

    result = step(state, {
      kind: ControllerEventKind.FOCUS_COMPLETED,
      operationId: firstFocusId,
      outcome: MutationOutcomeKind.SUCCESS,
    });
    expect(result.effects[0]).toEqual(
      expect.objectContaining({
        kind: ControllerEffectKind.FOCUS_KNOWN_ANCHOR,
        causeRemovedTabId: 2,
      })
    );
  });

  test("stale known anchor falls back once after canonical tab-gone", () => {
    let state = readyState();
    let result = step(state, {
      kind: ControllerEventKind.TAB_REMOVED,
      tabId: 1,
      isWindowClosing: false,
    });
    const focusId = result.state.focusOperation.operationId;
    state = result.state;

    result = step(state, {
      kind: ControllerEventKind.FOCUS_COMPLETED,
      operationId: focusId,
      outcome: MutationOutcomeKind.TAB_GONE,
    });
    state = result.state;
    expect(state.anchorTabId).toBeNull();
    expect(result.effects[0].kind).toBe(ControllerEffectKind.RECOVER_FOCUSED_ANCHOR);

    result = step(state, {
      kind: ControllerEventKind.FOCUS_COMPLETED,
      operationId: state.focusOperation.operationId,
      outcome: MutationOutcomeKind.TRANSIENT_EXHAUSTED,
    });
    expect(focusEffects(result)).toEqual([]);
    expect(kinds(result)).toEqual([ControllerEffectKind.RUN_RECONCILIATION]);
  });

  test.each([
    MutationOutcomeKind.SUCCESS,
    MutationOutcomeKind.TAB_GONE,
  ])("newer activation keeps stale focus completion (%s) from overwriting active", (outcome) => {
    let state = readyState();
    let result = step(state, {
      kind: ControllerEventKind.TAB_REMOVED,
      tabId: 1,
      isWindowClosing: false,
    });
    const focusId = result.state.focusOperation.operationId;
    state = apply(result.state, { kind: ControllerEventKind.TAB_ACTIVATED, tabId: 2 });
    result = step(state, {
      kind: ControllerEventKind.FOCUS_COMPLETED,
      operationId: focusId,
      outcome,
    });
    expect(result.state.activeTabId).toBe(2);
    expect(focusEffects(result)).toEqual([]);
  });

  test("reconciliation requests during focus coalesce behind focus", () => {
    let state = readyState();
    let result = step(state, {
      kind: ControllerEventKind.TAB_REMOVED,
      tabId: 1,
      isWindowClosing: false,
    });
    const focusId = result.state.focusOperation.operationId;
    state = result.state;
    for (const event of [
      { kind: ControllerEventKind.RECONCILIATION_REQUESTED },
      { kind: ControllerEventKind.TAB_CREATED },
      { kind: ControllerEventKind.TAB_MOVED },
      { kind: ControllerEventKind.TAB_ATTACHED, tabId: 8 },
    ]) {
      result = step(state, event);
      state = result.state;
      expect(result.effects).toEqual([]);
    }
    result = step(state, {
      kind: ControllerEventKind.FOCUS_COMPLETED,
      operationId: focusId,
      outcome: MutationOutcomeKind.SUCCESS,
    });
    expect(kinds(result)).toEqual([ControllerEffectKind.RUN_RECONCILIATION]);
  });

  test("structural events during reconciliation cause one follow-up and stale success cannot refresh anchor", () => {
    let state = readyState();
    let result = step(state, { kind: ControllerEventKind.TAB_CREATED });
    const reconcileId = result.state.reconciliation.operation.operationId;
    state = result.state;
    for (const event of [
      { kind: ControllerEventKind.TAB_MOVED },
      { kind: ControllerEventKind.TAB_ATTACHED, tabId: 8 },
      { kind: ControllerEventKind.TAB_CREATED },
    ]) state = step(state, event).state;

    result = step(state, {
      kind: ControllerEventKind.RECONCILE_COMPLETED,
      operationId: reconcileId,
      outcome: MutationOutcomeKind.SUCCESS,
      anchorTabId: 99,
    });
    expect(result.state.anchorTabId).toBe(3);
    expect(kinds(result)).toEqual([ControllerEffectKind.RUN_RECONCILIATION]);
  });

  test("fresh reconciliation success may refresh anchor but never active identity", () => {
    let state = readyState({ activeTabId: 1, anchorTabId: 3 });
    let result = step(state, { kind: ControllerEventKind.RECONCILIATION_REQUESTED });
    const operationId = result.state.reconciliation.operation.operationId;
    state = result.state;
    result = step(state, {
      kind: ControllerEventKind.RECONCILE_COMPLETED,
      operationId,
      outcome: MutationOutcomeKind.SUCCESS,
      anchorTabId: 4,
    });
    expect(result.state.activeTabId).toBe(1);
    expect(result.state.anchorTabId).toBe(4);
  });

  test("detach and attach affect independent controllers without close handoff", () => {
    const source = step(readyState({ activeTabId: 1, anchorTabId: 1 }), {
      kind: ControllerEventKind.TAB_DETACHED,
      tabId: 1,
    });
    const destination = step(readyState({ activeTabId: 20, anchorTabId: 21 }), {
      kind: ControllerEventKind.TAB_ATTACHED,
      tabId: 1,
    });
    expect(source.state.activeTabId).toBeNull();
    expect(source.state.anchorTabId).toBeNull();
    expect(focusEffects(source)).toEqual([]);
    expect(destination.state.activeTabId).toBe(20);
    expect(focusEffects(destination)).toEqual([]);
  });

  test("stale bootstrap seed cannot overwrite newer activation evidence", () => {
    let state = createWindowControllerState();
    state = apply(state, { kind: ControllerEventKind.TAB_ACTIVATED, tabId: 7 });
    const result = step(state, {
      kind: ControllerEventKind.BOOTSTRAP_SEEDED,
      observedRevision: 0,
      activeTabId: 6,
      anchorTabId: 8,
    });
    expect(result.state.phase).toBe(ControllerPhase.READY);
    expect(result.state.activeTabId).toBe(7);
    expect(result.state.anchorTabId).toBeNull();
  });

  test.each([
    MutationOutcomeKind.TRANSIENT_EXHAUSTED,
    MutationOutcomeKind.TAB_GONE,
  ])("reconciliation %s schedules bounded follow-up", (outcome) => {
    let state = readyState();
    let result = step(state, { kind: ControllerEventKind.RECONCILIATION_REQUESTED });
    const operationId = result.state.reconciliation.operation.operationId;
    state = result.state;
    result = step(state, {
      kind: ControllerEventKind.RECONCILE_COMPLETED,
      operationId,
      outcome,
    });
    expect(result.effects).toEqual([
      {
        kind: ControllerEffectKind.SCHEDULE_RECONCILIATION,
        originatingOperationId: operationId,
        reason: outcome,
      },
    ]);
    expect(result.state.reconciliation.operation).toBeNull();
  });

  test("fatal does not auto-retry; window-gone is terminal", () => {
    let state = readyState();
    let result = step(state, { kind: ControllerEventKind.RECONCILIATION_REQUESTED });
    let operationId = result.state.reconciliation.operation.operationId;
    state = result.state;
    result = step(state, {
      kind: ControllerEventKind.RECONCILE_COMPLETED,
      operationId,
      outcome: MutationOutcomeKind.FATAL,
    });
    expect(result.effects).toEqual([]);

    state = step(result.state, { kind: ControllerEventKind.RECONCILIATION_REQUESTED }).state;
    operationId = state.reconciliation.operation.operationId;
    state = apply(state, {
      kind: ControllerEventKind.RECONCILE_COMPLETED,
      operationId,
      outcome: MutationOutcomeKind.WINDOW_GONE,
    });
    expect(state.phase).toBe(ControllerPhase.CLOSED);
    expect(step(state, { kind: ControllerEventKind.TAB_CREATED })).toEqual({ state, effects: [] });
  });

  test("window-closing removal emits no work and unknown outcomes fail loudly", () => {
    const closing = step(readyState(), {
      kind: ControllerEventKind.TAB_REMOVED,
      tabId: 1,
      isWindowClosing: true,
    });
    expect(closing.effects).toEqual([]);

    let state = readyState();
    state = step(state, { kind: ControllerEventKind.RECONCILIATION_REQUESTED }).state;
    expect(() =>
      step(state, {
        kind: ControllerEventKind.RECONCILE_COMPLETED,
        operationId: state.reconciliation.operation.operationId,
        outcome: "mystery",
      })
    ).toThrow("Unknown mutation outcome: mystery");
  });
});

function generatedEvents(state) {
  const events = [
    { kind: ControllerEventKind.TAB_ACTIVATED, tabId: 1 },
    { kind: ControllerEventKind.TAB_ACTIVATED, tabId: 2 },
    { kind: ControllerEventKind.TAB_REMOVED, tabId: 1, isWindowClosing: false },
    { kind: ControllerEventKind.TAB_REMOVED, tabId: 3, isWindowClosing: false },
    { kind: ControllerEventKind.TAB_CREATED },
    { kind: ControllerEventKind.TAB_MOVED },
    { kind: ControllerEventKind.TAB_DETACHED, tabId: 1 },
    { kind: ControllerEventKind.TAB_ATTACHED, tabId: 4 },
    { kind: ControllerEventKind.TAB_UPDATED, tabId: 3, anchorStatus: "not-anchor" },
    { kind: ControllerEventKind.RECONCILIATION_REQUESTED },
  ];
  if (state.focusOperation) {
    for (const outcome of Object.values(MutationOutcomeKind)) {
      events.push({
        kind: ControllerEventKind.FOCUS_COMPLETED,
        operationId: state.focusOperation.operationId,
        outcome,
      });
    }
    events.push({
      kind: ControllerEventKind.FOCUS_COMPLETED,
      operationId: state.focusOperation.operationId + 1000,
      outcome: MutationOutcomeKind.SUCCESS,
    });
  }
  if (state.reconciliation.operation) {
    for (const outcome of Object.values(MutationOutcomeKind)) {
      events.push({
        kind: ControllerEventKind.RECONCILE_COMPLETED,
        operationId: state.reconciliation.operation.operationId,
        outcome,
        ...(outcome === MutationOutcomeKind.SUCCESS ? { anchorTabId: 3 } : {}),
      });
    }
    events.push({
      kind: ControllerEventKind.RECONCILE_COMPLETED,
      operationId: state.reconciliation.operation.operationId + 1000,
      outcome: MutationOutcomeKind.SUCCESS,
      anchorTabId: 9,
    });
  }
  return events;
}

function assertGeneratedInvariants(state, effects, seenOperationIds) {
  expect(state.focusOperation && state.reconciliation.operation).toBeFalsy();
  if (state.phase === ControllerPhase.CLOSED) {
    expect(state.focusOperation).toBeNull();
    expect(state.pendingFocusIntent).toBeNull();
    expect(state.reconciliation.operation).toBeNull();
    expect(state.reconciliation.requested).toBe(false);
  }
  for (const effect of effects) {
    if (
      [
        ControllerEffectKind.FOCUS_KNOWN_ANCHOR,
        ControllerEffectKind.RECOVER_FOCUSED_ANCHOR,
        ControllerEffectKind.RUN_RECONCILIATION,
      ].includes(effect.kind)
    ) {
      expect(seenOperationIds.has(effect.operationId)).toBe(false);
      seenOperationIds.add(effect.operationId);
      expect(effect.operationId).toBeLessThan(state.nextOperationId);
    }
  }
}

describe("bounded adversarial state exploration", () => {
  test("shortest-first traces preserve single-owner coordination invariants", () => {
    const MAX_DEPTH = 5;
    const initial = readyState();
    const queue = [{ state: initial, trace: [], seenOperationIds: new Set([1]) }];
    const visited = new Set([`0:${JSON.stringify(initial)}`]);
    let explored = 0;

    while (queue.length > 0) {
      const current = queue.shift();
      if (current.trace.length >= MAX_DEPTH) continue;
      for (const event of generatedEvents(current.state)) {
        const nextSeen = new Set(current.seenOperationIds);
        try {
          const result = step(current.state, event);
          assertGeneratedInvariants(result.state, result.effects, nextSeen);
          explored += 1;
          const trace = [...current.trace, event];
          const key = `${trace.length}:${JSON.stringify(result.state)}`;
          if (!visited.has(key) && result.state.phase !== ControllerPhase.CLOSED) {
            visited.add(key);
            queue.push({ state: result.state, trace, seenOperationIds: nextSeen });
          }
        } catch (error) {
          error.message = [
            "Generated WindowController counterexample",
            `trace=${JSON.stringify([...current.trace, event])}`,
            `state=${JSON.stringify(current.state)}`,
            error.message,
          ].join("\n");
          throw error;
        }
      }
    }
    expect(explored).toBeGreaterThan(1000);
  });
});
