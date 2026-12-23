import { describe, expect, test, vi } from "vitest";
import { createWindowController } from "../dist/src/window-controller.js";
import {
  ControllerEventKind,
  ControllerPhase,
} from "../dist/src/window-controller-contract.js";
import { MutationOutcomeKind } from "../dist/src/tab-mutation-policy.js";
import { createDeferred } from "./support/deterministic-operations.js";

const WINDOW_ID = 10;
const success = (details = {}) => ({
  kind: MutationOutcomeKind.SUCCESS,
  ...details,
});
const outcome = (kind) => ({ kind });

function snapshot(tabs, windowType = "normal") {
  return { windowType, tabs };
}

function tab(id, index, isAnchor = false) {
  return { id, index, isAnchor, removable: isAnchor };
}

const defaultSnapshot = () => snapshot([tab(1, 0), tab(3, 1, true)]);

function createAdapter(overrides = {}) {
  return {
    readWindowSnapshot: vi.fn(async () => success({ snapshot: defaultSnapshot() })),
    createRightmostAnchor: vi.fn(async () => success({ tabId: 4 })),
    activateTab: vi.fn(async () => success()),
    moveTabRight: vi.fn(async () => success()),
    removeTabs: vi.fn(async () => success()),
    ...overrides,
  };
}

function createManualScheduler() {
  const entries = [];
  const schedule = vi.fn((callback, delayMs) => {
    const entry = { callback, delayMs, cancelled: false };
    entries.push(entry);
    return () => {
      entry.cancelled = true;
    };
  });
  return { entries, schedule };
}

async function flushAsync(turns = 20) {
  for (let index = 0; index < turns; index += 1) {
    await Promise.resolve();
  }
}

async function readyController({
  adapter = createAdapter(),
  activeTabId = 1,
  anchorTabId = 3,
  schedule,
} = {}) {
  const controller = createWindowController({
    windowId: WINDOW_ID,
    adapter,
    ...(schedule ? { schedule } : {}),
  });
  controller.dispatch({
    kind: ControllerEventKind.BOOTSTRAP_SEEDED,
    observedRevision: 0,
    activeTabId,
    anchorTabId,
  });
  await flushAsync();
  expect(controller.getState().phase).toBe(ControllerPhase.READY);
  expect(controller.getState().reconciliation.operation).toBeNull();
  return { adapter, controller };
}

describe("production WindowController", () => {
  test("direct focus stays on the hot path and completes through the reducer", async () => {
    const { adapter, controller } = await readyController();
    vi.clearAllMocks();

    const result = controller.dispatch({
      kind: ControllerEventKind.TAB_REMOVED,
      tabId: 1,
      isWindowClosing: false,
    });

    expect(result.effects).toEqual([
      expect.objectContaining({ kind: "FocusKnownAnchor", tabId: 3 }),
    ]);
    expect(adapter.activateTab).toHaveBeenCalledWith(WINDOW_ID, 3, expect.any(Function));
    expect(adapter.readWindowSnapshot).not.toHaveBeenCalled();

    await flushAsync();
    expect(controller.getState().focusOperation).toBeNull();
    expect(adapter.readWindowSnapshot).toHaveBeenCalledTimes(1);
  });

  test("known-anchor tab-gone takes exactly one live recovery path", async () => {
    const { adapter, controller } = await readyController();
    vi.clearAllMocks();
    adapter.activateTab
      .mockResolvedValueOnce(outcome(MutationOutcomeKind.TAB_GONE))
      .mockResolvedValue(success());
    adapter.readWindowSnapshot.mockResolvedValue(
      success({ snapshot: snapshot([tab(2, 0), tab(4, 1, true)]) })
    );

    controller.dispatch({
      kind: ControllerEventKind.TAB_REMOVED,
      tabId: 1,
      isWindowClosing: false,
    });
    await flushAsync();

    expect(adapter.activateTab.mock.calls.slice(0, 2)).toEqual([
      [WINDOW_ID, 3, expect.any(Function)],
      [WINDOW_ID, 4, expect.any(Function)],
    ]);
    expect(adapter.activateTab).toHaveBeenCalledTimes(2);
    expect(controller.getState().focusOperation).toBeNull();
  });

  test("focused recovery repairs live structure, never reuses removed id, then activates a validated anchor", async () => {
    const adapter = createAdapter();
    const { controller } = await readyController({
      adapter,
      activeTabId: 3,
      anchorTabId: 3,
    });
    vi.clearAllMocks();

    adapter.readWindowSnapshot
      .mockResolvedValueOnce(
        success({ snapshot: snapshot([tab(3, 0, true), tab(8, 1)]) })
      )
      .mockResolvedValue(
        success({
          snapshot: snapshot([tab(3, 0, true), tab(8, 1), tab(4, 2, true)]),
        })
      );
    adapter.createRightmostAnchor.mockResolvedValue(success({ tabId: 4 }));

    controller.dispatch({
      kind: ControllerEventKind.TAB_REMOVED,
      tabId: 3,
      isWindowClosing: false,
    });
    await flushAsync();

    expect(adapter.createRightmostAnchor).toHaveBeenCalledWith(WINDOW_ID, {
      active: false,
    });
    expect(adapter.activateTab).toHaveBeenCalledWith(WINDOW_ID, 4, expect.any(Function));
    expect(adapter.activateTab).not.toHaveBeenCalledWith(WINDOW_ID, 3, expect.any(Function));
  });

  test("delayed focus completion cannot overwrite newer activation evidence", async () => {
    const focus = createDeferred();
    const adapter = createAdapter({
      activateTab: vi.fn(() => focus.promise),
    });
    const { controller } = await readyController({ adapter });
    vi.clearAllMocks();

    controller.dispatch({
      kind: ControllerEventKind.TAB_REMOVED,
      tabId: 1,
      isWindowClosing: false,
    });
    expect(adapter.activateTab).toHaveBeenCalledWith(WINDOW_ID, 3, expect.any(Function));

    controller.dispatch({ kind: ControllerEventKind.TAB_ACTIVATED, tabId: 2 });
    focus.resolve(success());
    await flushAsync();

    expect(controller.getState().activeTabId).toBe(2);
    expect(controller.getState().focusOperation).toBeNull();
  });

  test("window removal is terminal while focus work is outstanding", async () => {
    const focus = createDeferred();
    const adapter = createAdapter({ activateTab: vi.fn(() => focus.promise) });
    const { controller } = await readyController({ adapter });
    vi.clearAllMocks();

    controller.dispatch({
      kind: ControllerEventKind.TAB_REMOVED,
      tabId: 1,
      isWindowClosing: false,
    });
    controller.dispatch({ kind: ControllerEventKind.WINDOW_REMOVED });
    expect(controller.getState().phase).toBe(ControllerPhase.CLOSED);

    focus.resolve(success());
    await flushAsync();
    expect(controller.getState().phase).toBe(ControllerPhase.CLOSED);
    expect(adapter.readWindowSnapshot).not.toHaveBeenCalled();
  });

  test.each([
    {
      name: "NoOp",
      initial: snapshot([tab(5, 0), tab(6, 1, true)]),
      final: null,
      expectedAnchor: 6,
      expected: {},
    },
    {
      name: "CreateAnchor",
      initial: snapshot([tab(5, 0)]),
      final: snapshot([tab(5, 0), tab(9, 1, true)]),
      expectedAnchor: 9,
      expected: { create: [WINDOW_ID, { active: false }] },
    },
    {
      name: "RemoveDuplicateAnchors",
      initial: snapshot([tab(2, 0, true), tab(6, 1, true)]),
      final: snapshot([tab(6, 0, true)]),
      expectedAnchor: 6,
      expected: { remove: [WINDOW_ID, [2]] },
    },
    {
      name: "MoveAnchorRight",
      initial: snapshot([tab(6, 0, true), tab(7, 1)]),
      final: snapshot([tab(7, 0), tab(6, 1, true)]),
      expectedAnchor: 6,
      expected: { move: [WINDOW_ID, 6] },
    },
    {
      name: "RemoveDuplicatesThenMove",
      initial: snapshot([
        tab(2, 0, true),
        tab(6, 1, true),
        tab(7, 2),
      ]),
      final: snapshot([tab(7, 0), tab(6, 1, true)]),
      expectedAnchor: 6,
      expected: {
        remove: [WINDOW_ID, [2]],
        move: [WINDOW_ID, 6],
      },
    },
  ])("executes planner kind $name without re-planning policy", async (scenario) => {
    const { adapter, controller } = await readyController();
    vi.clearAllMocks();
    adapter.createRightmostAnchor.mockResolvedValue(success({ tabId: 9 }));
    adapter.readWindowSnapshot
      .mockResolvedValueOnce(success({ snapshot: scenario.initial }))
      .mockResolvedValue(
        success({ snapshot: scenario.final ?? scenario.initial })
      );

    controller.dispatch({ kind: ControllerEventKind.RECONCILIATION_REQUESTED });
    await flushAsync();

    if (scenario.expected.create) {
      expect(adapter.createRightmostAnchor).toHaveBeenCalledWith(
        ...scenario.expected.create
      );
    } else {
      expect(adapter.createRightmostAnchor).not.toHaveBeenCalled();
    }
    if (scenario.expected.remove) {
      expect(adapter.removeTabs).toHaveBeenCalledWith(...scenario.expected.remove);
    } else {
      expect(adapter.removeTabs).not.toHaveBeenCalled();
    }
    if (scenario.expected.move) {
      expect(adapter.moveTabRight).toHaveBeenCalledWith(...scenario.expected.move);
    } else {
      expect(adapter.moveTabRight).not.toHaveBeenCalled();
    }
    expect(controller.getState().anchorTabId).toBe(scenario.expectedAnchor);
  });

  test("superseded multi-step reconciliation stops before the next mutation", async () => {
    const remove = createDeferred();
    const focus = createDeferred();
    const adapter = createAdapter({
      removeTabs: vi.fn(() => remove.promise),
      activateTab: vi.fn(() => focus.promise),
    });
    const { controller } = await readyController({ adapter });
    vi.clearAllMocks();
    adapter.readWindowSnapshot.mockResolvedValue(
      success({
        snapshot: snapshot([
          tab(2, 0, true),
          tab(3, 1, true),
          tab(7, 2),
        ]),
      })
    );

    controller.dispatch({ kind: ControllerEventKind.RECONCILIATION_REQUESTED });
    await flushAsync();
    expect(adapter.removeTabs).toHaveBeenCalledWith(WINDOW_ID, [2]);

    controller.dispatch({
      kind: ControllerEventKind.TAB_REMOVED,
      tabId: 1,
      isWindowClosing: false,
    });
    remove.resolve(success());
    await flushAsync();

    expect(adapter.moveTabRight).not.toHaveBeenCalled();
    focus.resolve(success());
    await flushAsync();
  });

  test("ownership lost while snapshot read is pending prevents the first mutation", async () => {
    const read = createDeferred();
    const adapter = createAdapter({
      readWindowSnapshot: vi.fn(() => read.promise),
    });
    const controller = createWindowController({ windowId: WINDOW_ID, adapter });
    controller.dispatch({
      kind: ControllerEventKind.BOOTSTRAP_SEEDED,
      observedRevision: 0,
      activeTabId: 1,
      anchorTabId: 3,
    });
    expect(adapter.readWindowSnapshot).toHaveBeenCalledTimes(1);

    controller.dispatch({ kind: ControllerEventKind.WINDOW_REMOVED });
    read.resolve(success({ snapshot: snapshot([tab(8, 0)]) }));
    await flushAsync();

    expect(adapter.createRightmostAnchor).not.toHaveBeenCalled();
    expect(controller.getState().phase).toBe(ControllerPhase.CLOSED);
  });

  test.each([
    MutationOutcomeKind.SUCCESS,
    MutationOutcomeKind.TRANSIENT_EXHAUSTED,
    MutationOutcomeKind.TAB_GONE,
    MutationOutcomeKind.WINDOW_GONE,
    MutationOutcomeKind.FATAL,
  ])("propagates canonical reconciliation outcome %s", async (kind) => {
    const scheduler = createManualScheduler();
    const { adapter, controller } = await readyController({
      schedule: scheduler.schedule,
    });
    vi.clearAllMocks();
    scheduler.schedule.mockClear();
    const moving = snapshot([tab(3, 0, true), tab(7, 1)]);
    const valid = snapshot([tab(7, 0), tab(3, 1, true)]);
    adapter.readWindowSnapshot
      .mockResolvedValueOnce(success({ snapshot: moving }))
      .mockResolvedValue(success({ snapshot: valid }));
    adapter.moveTabRight.mockResolvedValue(outcome(kind));

    controller.dispatch({ kind: ControllerEventKind.RECONCILIATION_REQUESTED });
    await flushAsync();

    if (kind === MutationOutcomeKind.WINDOW_GONE) {
      expect(controller.getState().phase).toBe(ControllerPhase.CLOSED);
    } else {
      expect(controller.getState().phase).toBe(ControllerPhase.READY);
    }
    if (
      kind === MutationOutcomeKind.TRANSIENT_EXHAUSTED ||
      kind === MutationOutcomeKind.TAB_GONE
    ) {
      expect(scheduler.schedule).toHaveBeenCalledTimes(1);
    } else {
      expect(scheduler.schedule).not.toHaveBeenCalled();
    }
  });

  test("ScheduleReconciliation allows one automatic retry and cannot form a timer loop", async () => {
    const scheduler = createManualScheduler();
    const { adapter, controller } = await readyController({
      schedule: scheduler.schedule,
    });
    vi.clearAllMocks();
    scheduler.schedule.mockClear();
    adapter.readWindowSnapshot.mockResolvedValue(
      success({ snapshot: snapshot([tab(3, 0, true), tab(7, 1)]) })
    );
    adapter.moveTabRight.mockResolvedValue(
      outcome(MutationOutcomeKind.TRANSIENT_EXHAUSTED)
    );

    controller.dispatch({ kind: ControllerEventKind.RECONCILIATION_REQUESTED });
    await flushAsync();
    expect(scheduler.entries).toHaveLength(1);
    expect(scheduler.entries[0].delayMs).toBeGreaterThanOrEqual(0);

    scheduler.entries[0].callback();
    await flushAsync();

    expect(adapter.moveTabRight).toHaveBeenCalledTimes(2);
    expect(scheduler.entries).toHaveLength(1);
  });

  test("a newer reconciliation invalidates a stale scheduled callback", async () => {
    const scheduler = createManualScheduler();
    const { adapter, controller } = await readyController({
      schedule: scheduler.schedule,
    });
    vi.clearAllMocks();
    scheduler.schedule.mockClear();
    const moving = snapshot([tab(3, 0, true), tab(7, 1)]);
    const valid = snapshot([tab(7, 0), tab(3, 1, true)]);
    adapter.readWindowSnapshot.mockResolvedValue(success({ snapshot: moving }));
    adapter.moveTabRight
      .mockResolvedValueOnce(outcome(MutationOutcomeKind.TRANSIENT_EXHAUSTED))
      .mockResolvedValue(success());

    controller.dispatch({ kind: ControllerEventKind.RECONCILIATION_REQUESTED });
    await flushAsync();
    expect(scheduler.entries).toHaveLength(1);
    const staleCallback = scheduler.entries[0].callback;

    adapter.readWindowSnapshot
      .mockResolvedValueOnce(success({ snapshot: moving }))
      .mockResolvedValue(success({ snapshot: valid }));
    controller.dispatch({ kind: ControllerEventKind.TAB_CREATED });
    await flushAsync();
    const callsBeforeStaleCallback = adapter.readWindowSnapshot.mock.calls.length;

    staleCallback();
    await flushAsync();
    expect(adapter.readWindowSnapshot).toHaveBeenCalledTimes(
      callsBeforeStaleCallback
    );
  });

  test("window closure invalidates scheduled callbacks", async () => {
    const scheduler = createManualScheduler();
    const { adapter, controller } = await readyController({
      schedule: scheduler.schedule,
    });
    vi.clearAllMocks();
    scheduler.schedule.mockClear();
    adapter.readWindowSnapshot.mockResolvedValue(
      success({ snapshot: snapshot([tab(3, 0, true), tab(7, 1)]) })
    );
    adapter.moveTabRight.mockResolvedValue(
      outcome(MutationOutcomeKind.TAB_GONE)
    );

    controller.dispatch({ kind: ControllerEventKind.RECONCILIATION_REQUESTED });
    await flushAsync();
    const staleCallback = scheduler.entries[0].callback;
    controller.dispatch({ kind: ControllerEventKind.WINDOW_REMOVED });
    staleCallback();
    await flushAsync();

    expect(controller.getState().phase).toBe(ControllerPhase.CLOSED);
    expect(adapter.readWindowSnapshot).toHaveBeenCalledTimes(1);
  });

  test("repeated structural events coalesce to one follow-up reconciliation", async () => {
    const firstRead = createDeferred();
    const { adapter, controller } = await readyController();
    vi.clearAllMocks();
    adapter.readWindowSnapshot
      .mockImplementationOnce(() => firstRead.promise)
      .mockResolvedValue(success({ snapshot: defaultSnapshot() }));

    controller.dispatch({ kind: ControllerEventKind.TAB_CREATED });
    await flushAsync();
    expect(adapter.readWindowSnapshot).toHaveBeenCalledTimes(1);

    controller.dispatch({ kind: ControllerEventKind.TAB_MOVED });
    controller.dispatch({ kind: ControllerEventKind.TAB_ATTACHED, tabId: 8 });
    controller.dispatch({ kind: ControllerEventKind.TAB_CREATED });
    expect(adapter.readWindowSnapshot).toHaveBeenCalledTimes(1);

    firstRead.resolve(success({ snapshot: defaultSnapshot() }));
    await flushAsync();
    expect(adapter.readWindowSnapshot).toHaveBeenCalledTimes(2);
  });

  test("two controller instances keep window ownership independent", async () => {
    const firstAdapter = createAdapter();
    const secondAdapter = createAdapter({
      readWindowSnapshot: vi.fn(async () =>
        success({ snapshot: snapshot([tab(20, 0), tab(30, 1, true)]) })
      ),
    });
    const first = createWindowController({ windowId: 10, adapter: firstAdapter });
    const second = createWindowController({ windowId: 20, adapter: secondAdapter });

    first.dispatch({
      kind: ControllerEventKind.BOOTSTRAP_SEEDED,
      observedRevision: 0,
      activeTabId: 1,
      anchorTabId: 3,
    });
    second.dispatch({
      kind: ControllerEventKind.BOOTSTRAP_SEEDED,
      observedRevision: 0,
      activeTabId: 20,
      anchorTabId: 30,
    });
    await flushAsync();
    vi.clearAllMocks();

    first.dispatch({
      kind: ControllerEventKind.TAB_REMOVED,
      tabId: 1,
      isWindowClosing: false,
    });
    expect(firstAdapter.activateTab).toHaveBeenCalledWith(10, 3, expect.any(Function));
    expect(secondAdapter.activateTab).not.toHaveBeenCalled();
    expect(second.getState().activeTabId).toBe(20);
  });

  test("fresh instances reconstruct independently after service-worker-style state loss", async () => {
    const adapter = createAdapter();
    const first = createWindowController({ windowId: WINDOW_ID, adapter });
    first.dispatch({
      kind: ControllerEventKind.BOOTSTRAP_SEEDED,
      observedRevision: 0,
      activeTabId: 1,
      anchorTabId: 3,
    });
    await flushAsync();
    expect(first.getState().nextOperationId).toBeGreaterThan(1);

    const reconstructed = createWindowController({
      windowId: WINDOW_ID,
      adapter: createAdapter(),
    });
    expect(reconstructed.getState().phase).toBe(ControllerPhase.UNSEEDED);
    expect(reconstructed.getState().nextOperationId).toBe(1);
    reconstructed.dispatch({
      kind: ControllerEventKind.BOOTSTRAP_SEEDED,
      observedRevision: 0,
      activeTabId: 1,
      anchorTabId: 3,
    });
    await flushAsync();
    expect(reconstructed.getState().phase).toBe(ControllerPhase.READY);
    expect(reconstructed.getState().anchorTabId).toBe(3);
  });
});
