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

async function flushAsync(turns = 20) {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
}

async function readyController(adapter, { activeTabId = 1, anchorTabId = 3 } = {}) {
  const controller = createWindowController({ windowId: WINDOW_ID, adapter });
  controller.dispatch({
    kind: ControllerEventKind.BOOTSTRAP_SEEDED,
    observedRevision: 0,
    activeTabId,
    anchorTabId,
  });
  await flushAsync();
  vi.clearAllMocks();
  return controller;
}

function expectClosed(controller) {
  expect(controller.getState().phase).toBe(ControllerPhase.CLOSED);
  expect(controller.getState().focusOperation).toBeNull();
  expect(controller.getState().reconciliation.operation).toBeNull();
}

describe("WindowController adversarial lifecycle", () => {
  test("window removal during focused recovery read cannot create or activate later", async () => {
    const adapter = createAdapter();
    const controller = await readyController(adapter, {
      activeTabId: 3,
      anchorTabId: 3,
    });
    const read = createDeferred();
    adapter.readWindowSnapshot.mockImplementationOnce(() => read.promise);

    controller.dispatch({
      kind: ControllerEventKind.TAB_REMOVED,
      tabId: 3,
      isWindowClosing: false,
    });
    controller.dispatch({ kind: ControllerEventKind.WINDOW_REMOVED });
    read.resolve(success({ snapshot: snapshot([tab(8, 0)]) }));
    await flushAsync();

    expect(adapter.createRightmostAnchor).not.toHaveBeenCalled();
    expect(adapter.activateTab).not.toHaveBeenCalled();
    expectClosed(controller);
  });

  test("window removal during focused recovery mutation allows only the already-dispatched mutation", async () => {
    const adapter = createAdapter();
    const controller = await readyController(adapter, {
      activeTabId: 3,
      anchorTabId: 3,
    });
    const create = createDeferred();
    adapter.readWindowSnapshot.mockResolvedValueOnce(
      success({ snapshot: snapshot([tab(8, 0)]) })
    );
    adapter.createRightmostAnchor.mockImplementationOnce(() => create.promise);

    controller.dispatch({
      kind: ControllerEventKind.TAB_REMOVED,
      tabId: 3,
      isWindowClosing: false,
    });
    await flushAsync();
    expect(adapter.createRightmostAnchor).toHaveBeenCalledTimes(1);

    controller.dispatch({ kind: ControllerEventKind.WINDOW_REMOVED });
    create.resolve(success({ tabId: 4 }));
    await flushAsync();

    expect(adapter.readWindowSnapshot).toHaveBeenCalledTimes(1);
    expect(adapter.activateTab).not.toHaveBeenCalled();
    expectClosed(controller);
  });

  test("window removal while recovery activation is in flight never resurrects the controller", async () => {
    const adapter = createAdapter();
    const controller = await readyController(adapter, {
      activeTabId: 3,
      anchorTabId: 3,
    });
    const activation = createDeferred();
    adapter.readWindowSnapshot.mockResolvedValueOnce(
      success({ snapshot: snapshot([tab(8, 0), tab(4, 1, true)]) })
    );
    adapter.activateTab.mockImplementationOnce(() => activation.promise);

    controller.dispatch({
      kind: ControllerEventKind.TAB_REMOVED,
      tabId: 3,
      isWindowClosing: false,
    });
    await flushAsync();
    expect(adapter.activateTab).toHaveBeenCalledWith(WINDOW_ID, 4, expect.any(Function));

    controller.dispatch({ kind: ControllerEventKind.WINDOW_REMOVED });
    activation.resolve(success());
    await flushAsync();

    expect(adapter.activateTab).toHaveBeenCalledTimes(1);
    expectClosed(controller);
  });

  test("window removal during reconciliation mutation prevents validation and later work", async () => {
    const adapter = createAdapter();
    const controller = await readyController(adapter);
    const move = createDeferred();
    adapter.readWindowSnapshot.mockResolvedValueOnce(
      success({ snapshot: snapshot([tab(3, 0, true), tab(7, 1)]) })
    );
    adapter.moveTabRight.mockImplementationOnce(() => move.promise);

    controller.dispatch({ kind: ControllerEventKind.RECONCILIATION_REQUESTED });
    await flushAsync();
    expect(adapter.moveTabRight).toHaveBeenCalledWith(WINDOW_ID, 3);

    controller.dispatch({ kind: ControllerEventKind.WINDOW_REMOVED });
    move.resolve(success());
    await flushAsync();

    expect(adapter.readWindowSnapshot).toHaveBeenCalledTimes(1);
    expectClosed(controller);
  });

  test("window removal during final validation read leaves only that already-dispatched read", async () => {
    const adapter = createAdapter();
    const controller = await readyController(adapter);
    const finalRead = createDeferred();
    adapter.readWindowSnapshot
      .mockResolvedValueOnce(
        success({ snapshot: snapshot([tab(3, 0, true), tab(7, 1)]) })
      )
      .mockImplementationOnce(() => finalRead.promise);
    adapter.moveTabRight.mockResolvedValueOnce(success());

    controller.dispatch({ kind: ControllerEventKind.RECONCILIATION_REQUESTED });
    await flushAsync();
    expect(adapter.readWindowSnapshot).toHaveBeenCalledTimes(2);

    controller.dispatch({ kind: ControllerEventKind.WINDOW_REMOVED });
    finalRead.resolve(
      success({ snapshot: snapshot([tab(7, 0), tab(3, 1, true)]) })
    );
    await flushAsync();

    expect(adapter.readWindowSnapshot).toHaveBeenCalledTimes(2);
    expectClosed(controller);
  });
});
