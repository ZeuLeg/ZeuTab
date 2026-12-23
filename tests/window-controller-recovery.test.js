import { describe, expect, test, vi } from "vitest";
import { createWindowController } from "../dist/src/window-controller.js";
import { ControllerEventKind } from "../dist/src/window-controller-contract.js";
import { MutationOutcomeKind } from "../dist/src/tab-mutation-policy.js";
import { createDeferred } from "./support/deterministic-operations.js";

const WINDOW_ID = 10;
const success = (details = {}) => ({
  kind: MutationOutcomeKind.SUCCESS,
  ...details,
});
const outcome = (kind) => ({ kind });
const tab = (id, index, isAnchor = false) => ({ id, index, isAnchor });
const snapshot = (tabs) => ({ windowType: "normal", tabs });

function createManualScheduler() {
  const entries = [];
  return {
    entries,
    schedule(callback, delayMs) {
      const entry = { callback, delayMs, cancelled: false };
      entries.push(entry);
      return () => {
        entry.cancelled = true;
      };
    },
  };
}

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

async function flushAsync(turns = 20) {
  for (let index = 0; index < turns; index += 1) {
    await Promise.resolve();
  }
}

async function readyController(adapter, schedule) {
  const controller = createWindowController({
    windowId: WINDOW_ID,
    adapter,
    schedule,
  });
  controller.dispatch({
    kind: ControllerEventKind.BOOTSTRAP_SEEDED,
    observedRevision: 0,
    activeTabId: 1,
    anchorTabId: 3,
  });
  await flushAsync();
  vi.clearAllMocks();
  return controller;
}

describe("WindowController bounded recovery details", () => {
  test("second newer activation invalidates recovery before its first mutation", async () => {
    const adapter = createAdapter();
    const controller = await readyController(adapter);
    const recoveryRead = createDeferred();

    adapter.activateTab.mockResolvedValueOnce(
      outcome(MutationOutcomeKind.TAB_GONE)
    );
    adapter.readWindowSnapshot.mockImplementationOnce(() => recoveryRead.promise);

    controller.dispatch({
      kind: ControllerEventKind.TAB_REMOVED,
      tabId: 1,
      isWindowClosing: false,
    });
    await flushAsync();
    expect(adapter.activateTab).toHaveBeenCalledWith(WINDOW_ID, 3, expect.any(Function));
    expect(adapter.readWindowSnapshot).toHaveBeenCalledTimes(1);

    // The first activation is the bounded post-remove ambiguity allowance;
    // another activation is unambiguously newer controller-visible evidence.
    controller.dispatch({ kind: ControllerEventKind.TAB_ACTIVATED, tabId: 2 });
    controller.dispatch({ kind: ControllerEventKind.TAB_ACTIVATED, tabId: 9 });
    recoveryRead.resolve(success({ snapshot: snapshot([tab(9, 0)]) }));
    await flushAsync();

    expect(adapter.createRightmostAnchor).not.toHaveBeenCalled();
    expect(adapter.moveTabRight).not.toHaveBeenCalled();
    expect(adapter.removeTabs).not.toHaveBeenCalled();
    expect(adapter.activateTab).toHaveBeenCalledTimes(1);
    expect(controller.getState().activeTabId).toBe(9);
    expect(controller.getState().focusOperation).toBeNull();
  });

  test("scheduled recovery coalesces behind focus and still consumes its one retry budget", async () => {
    const scheduler = createManualScheduler();
    const adapter = createAdapter();
    const controller = await readyController(adapter, scheduler.schedule);
    const focus = createDeferred();
    const moving = snapshot([tab(3, 0, true), tab(7, 1)]);

    adapter.readWindowSnapshot.mockResolvedValue(success({ snapshot: moving }));
    adapter.moveTabRight.mockResolvedValue(
      outcome(MutationOutcomeKind.TRANSIENT_EXHAUSTED)
    );
    adapter.activateTab.mockImplementation(() => focus.promise);

    controller.dispatch({ kind: ControllerEventKind.RECONCILIATION_REQUESTED });
    await flushAsync();
    expect(scheduler.entries).toHaveLength(1);

    controller.dispatch({
      kind: ControllerEventKind.TAB_REMOVED,
      tabId: 1,
      isWindowClosing: false,
    });
    expect(adapter.activateTab).toHaveBeenCalledWith(WINDOW_ID, 3, expect.any(Function));

    scheduler.entries[0].callback();
    await flushAsync();
    expect(controller.getState().reconciliation.requested).toBe(true);
    expect(adapter.moveTabRight).toHaveBeenCalledTimes(1);

    focus.resolve(success());
    await flushAsync();

    expect(adapter.moveTabRight).toHaveBeenCalledTimes(2);
    expect(scheduler.entries).toHaveLength(1);
  });

  test("post-mutation structural drift is not reported as a validated success", async () => {
    const scheduler = createManualScheduler();
    const adapter = createAdapter();
    const controller = await readyController(adapter, scheduler.schedule);
    const moving = snapshot([tab(3, 0, true), tab(7, 1)]);

    adapter.readWindowSnapshot.mockResolvedValue(success({ snapshot: moving }));
    adapter.moveTabRight.mockResolvedValue(success());

    controller.dispatch({ kind: ControllerEventKind.RECONCILIATION_REQUESTED });
    await flushAsync();

    expect(adapter.moveTabRight).toHaveBeenCalledWith(WINDOW_ID, 3);
    expect(adapter.readWindowSnapshot).toHaveBeenCalledTimes(2);
    expect(controller.getState().anchorTabId).toBe(3);
    expect(scheduler.entries).toHaveLength(1);
  });
});
