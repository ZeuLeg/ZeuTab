import { describe, expect, test, vi } from "vitest";
import { createWindowController } from "../dist/src/window-controller.js";
import { ControllerEventKind } from "../dist/src/window-controller-contract.js";
import { MutationOutcomeKind } from "../dist/src/tab-mutation-policy.js";
import { createDeferred } from "./support/deterministic-operations.js";

const success = (details = {}) => ({ kind: MutationOutcomeKind.SUCCESS, ...details });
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

async function readyController(adapter) {
  const controller = createWindowController({ windowId: 10, adapter });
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

describe("WindowController stale rejected promises", () => {
  test("rejected stale snapshot read releases ownership and starts the dirty follow-up", async () => {
    const adapter = createAdapter();
    const controller = await readyController(adapter);
    const staleRead = createDeferred();
    const freshRead = createDeferred();
    adapter.readWindowSnapshot
      .mockImplementationOnce(() => staleRead.promise)
      .mockImplementationOnce(() => freshRead.promise);

    controller.dispatch({ kind: ControllerEventKind.RECONCILIATION_REQUESTED });
    await flushAsync();
    const staleOperationId = controller.getState().reconciliation.operation.operationId;

    controller.dispatch({ kind: ControllerEventKind.TAB_CREATED });
    staleRead.reject(new Error("read rejected after newer evidence"));
    await flushAsync();

    expect(adapter.readWindowSnapshot).toHaveBeenCalledTimes(2);
    expect(controller.getState().reconciliation.operation?.operationId).not.toBe(
      staleOperationId
    );
  });

  test("rejected stale mutation releases ownership and never leaves the controller wedged", async () => {
    const adapter = createAdapter();
    const controller = await readyController(adapter);
    const move = createDeferred();
    const freshRead = createDeferred();
    adapter.readWindowSnapshot
      .mockResolvedValueOnce(
        success({ snapshot: snapshot([tab(3, 0, true), tab(7, 1)]) })
      )
      .mockImplementationOnce(() => freshRead.promise);
    adapter.moveTabRight.mockImplementationOnce(() => move.promise);

    controller.dispatch({ kind: ControllerEventKind.RECONCILIATION_REQUESTED });
    await flushAsync();
    const staleOperationId = controller.getState().reconciliation.operation.operationId;
    expect(adapter.moveTabRight).toHaveBeenCalledTimes(1);

    controller.dispatch({ kind: ControllerEventKind.TAB_CREATED });
    move.reject(new Error("mutation rejected after newer evidence"));
    await flushAsync();

    expect(adapter.readWindowSnapshot).toHaveBeenCalledTimes(2);
    expect(controller.getState().reconciliation.operation?.operationId).not.toBe(
      staleOperationId
    );
  });
});
