import { describe, expect, test, vi } from "vitest";
import { createWindowController } from "../dist/src/window-controller.js";
import { ControllerEventKind } from "../dist/src/window-controller-contract.js";
import { MutationOutcomeKind } from "../dist/src/tab-mutation-policy.js";
import { createDeferred } from "./support/deterministic-operations.js";

const success = (details = {}) => ({ kind: MutationOutcomeKind.SUCCESS, ...details });
const outcome = (kind) => ({ kind });
const tab = (id, index, isAnchor = false) => ({ id, index, isAnchor });
const snapshot = (tabs) => ({ windowType: "normal", tabs });

function createAdapter() {
  return {
    readWindowSnapshot: vi.fn(async () =>
      success({ snapshot: snapshot([tab(1, 0), tab(3, 1, true)]) })
    ),
    createRightmostAnchor: vi.fn(async () => success({ tabId: 4 })),
    activateTab: vi.fn(async () => success()),
    moveTabRight: vi.fn(async () => success()),
    removeTabs: vi.fn(async () => success()),
  };
}

function createScheduler() {
  const entries = [];
  return {
    entries,
    schedule: vi.fn((callback, delayMs) => {
      const entry = { callback, delayMs, cancelled: false };
      entries.push(entry);
      return () => { entry.cancelled = true; };
    }),
  };
}

async function flushAsync(turns = 20) {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
}

async function readyController(adapter, scheduler, windowId = 10) {
  const controller = createWindowController({
    windowId,
    adapter,
    schedule: scheduler.schedule,
  });
  controller.dispatch({
    kind: ControllerEventKind.BOOTSTRAP_SEEDED,
    observedRevision: 0,
    activeTabId: 1,
    anchorTabId: 3,
  });
  await flushAsync();
  vi.clearAllMocks();
  scheduler.entries.length = 0;
  scheduler.schedule.mockClear();
  return controller;
}

describe("WindowController adversarial scheduling", () => {
  test.each([
    MutationOutcomeKind.TRANSIENT_EXHAUSTED,
    MutationOutcomeKind.TAB_GONE,
  ])("automatic retry for %s cannot schedule itself again", async (failureKind) => {
    const adapter = createAdapter();
    const scheduler = createScheduler();
    const controller = await readyController(adapter, scheduler);
    adapter.readWindowSnapshot.mockResolvedValue(
      success({ snapshot: snapshot([tab(3, 0, true), tab(7, 1)]) })
    );
    adapter.moveTabRight.mockResolvedValue(outcome(failureKind));

    controller.dispatch({ kind: ControllerEventKind.RECONCILIATION_REQUESTED });
    await flushAsync();
    expect(scheduler.entries).toHaveLength(1);

    scheduler.entries[0].callback();
    await flushAsync();

    expect(adapter.moveTabRight).toHaveBeenCalledTimes(2);
    expect(scheduler.entries).toHaveLength(1);
  });

  test("scheduled retry firing during focus keeps one-retry provenance until reconciliation starts", async () => {
    const adapter = createAdapter();
    const scheduler = createScheduler();
    const controller = await readyController(adapter, scheduler);
    const focus = createDeferred();
    adapter.readWindowSnapshot.mockResolvedValue(
      success({ snapshot: snapshot([tab(3, 0, true), tab(7, 1)]) })
    );
    adapter.moveTabRight.mockResolvedValue(
      outcome(MutationOutcomeKind.TAB_GONE)
    );
    adapter.activateTab.mockImplementationOnce(() => focus.promise);

    controller.dispatch({ kind: ControllerEventKind.RECONCILIATION_REQUESTED });
    await flushAsync();
    expect(scheduler.entries).toHaveLength(1);

    controller.dispatch({
      kind: ControllerEventKind.TAB_REMOVED,
      tabId: 1,
      isWindowClosing: false,
    });
    scheduler.entries[0].callback();
    await flushAsync();
    expect(adapter.moveTabRight).toHaveBeenCalledTimes(1);

    focus.resolve(success());
    await flushAsync();

    expect(adapter.moveTabRight).toHaveBeenCalledTimes(2);
    expect(scheduler.entries).toHaveLength(1);
  });

  test("a cancelled callback remains inert even when invoked manually", async () => {
    const adapter = createAdapter();
    const scheduler = createScheduler();
    const controller = await readyController(adapter, scheduler);
    const moving = snapshot([tab(3, 0, true), tab(7, 1)]);
    const valid = snapshot([tab(7, 0), tab(3, 1, true)]);
    adapter.readWindowSnapshot.mockResolvedValue(success({ snapshot: moving }));
    adapter.moveTabRight
      .mockResolvedValueOnce(outcome(MutationOutcomeKind.TAB_GONE))
      .mockResolvedValue(success());

    controller.dispatch({ kind: ControllerEventKind.RECONCILIATION_REQUESTED });
    await flushAsync();
    const stale = scheduler.entries[0];

    adapter.readWindowSnapshot
      .mockResolvedValueOnce(success({ snapshot: moving }))
      .mockResolvedValue(success({ snapshot: valid }));
    controller.dispatch({ kind: ControllerEventKind.TAB_CREATED });
    await flushAsync();
    expect(stale.cancelled).toBe(true);
    const calls = adapter.readWindowSnapshot.mock.calls.length;

    stale.callback();
    await flushAsync();
    expect(adapter.readWindowSnapshot).toHaveBeenCalledTimes(calls);
  });

  test("timer and delayed work are isolated between controllers", async () => {
    const firstAdapter = createAdapter();
    const secondAdapter = createAdapter();
    const firstScheduler = createScheduler();
    const secondScheduler = createScheduler();
    const first = await readyController(firstAdapter, firstScheduler, 10);
    const second = await readyController(secondAdapter, secondScheduler, 20);

    firstAdapter.readWindowSnapshot.mockResolvedValue(
      success({ snapshot: snapshot([tab(3, 0, true), tab(7, 1)]) })
    );
    firstAdapter.moveTabRight.mockResolvedValue(
      outcome(MutationOutcomeKind.TRANSIENT_EXHAUSTED)
    );
    first.dispatch({ kind: ControllerEventKind.RECONCILIATION_REQUESTED });
    await flushAsync();

    expect(firstScheduler.entries).toHaveLength(1);
    expect(secondScheduler.entries).toHaveLength(0);
    firstScheduler.entries[0].callback();
    await flushAsync();

    expect(secondAdapter.readWindowSnapshot).not.toHaveBeenCalled();
    expect(second.getState().activeTabId).toBe(1);
  });
});
