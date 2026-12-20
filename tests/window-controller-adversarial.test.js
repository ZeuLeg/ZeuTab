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
const tab = (id, index, isAnchor = false) => ({ id, index, isAnchor, removable: isAnchor });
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
  for (let index = 0; index < turns; index += 1) {
    await Promise.resolve();
  }
}

async function readyController(adapter) {
  const controller = createWindowController({ windowId: WINDOW_ID, adapter });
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

describe("WindowController adversarial reconciliation ownership", () => {
  test("newer activation while the snapshot read is pending blocks stale duplicate removal", async () => {
    const adapter = createAdapter();
    const controller = await readyController(adapter);
    const staleRead = createDeferred();
    const freshRead = createDeferred();

    adapter.readWindowSnapshot
      .mockImplementationOnce(() => staleRead.promise)
      .mockImplementationOnce(() => freshRead.promise);

    controller.dispatch({ kind: ControllerEventKind.RECONCILIATION_REQUESTED });
    await flushAsync();
    const staleOperationId =
      controller.getState().reconciliation.operation.operationId;

    controller.dispatch({ kind: ControllerEventKind.TAB_ACTIVATED, tabId: 2 });
    staleRead.resolve(
      success({
        snapshot: snapshot([tab(2, 0, true), tab(3, 1, true)]),
      })
    );
    await flushAsync();

    expect(adapter.removeTabs).not.toHaveBeenCalled();
    expect(adapter.moveTabRight).not.toHaveBeenCalled();
    expect(controller.getState().activeTabId).toBe(2);
    expect(controller.getState().reconciliation.operation?.operationId).not.toBe(
      staleOperationId
    );
  });

  test("structural evidence during duplicate removal blocks the stale follow-up move", async () => {
    const adapter = createAdapter();
    const controller = await readyController(adapter);
    const remove = createDeferred();
    const freshRead = createDeferred();

    adapter.readWindowSnapshot
      .mockResolvedValueOnce(
        success({
          snapshot: snapshot([
            tab(2, 0, true),
            tab(3, 1, true),
            tab(7, 2),
          ]),
        })
      )
      .mockImplementationOnce(() => freshRead.promise);
    adapter.removeTabs.mockImplementationOnce(() => remove.promise);

    controller.dispatch({ kind: ControllerEventKind.RECONCILIATION_REQUESTED });
    await flushAsync();
    const staleOperationId =
      controller.getState().reconciliation.operation.operationId;
    expect(adapter.removeTabs).toHaveBeenCalledWith(WINDOW_ID, [2]);

    controller.dispatch({ kind: ControllerEventKind.TAB_CREATED });
    remove.resolve(success());
    await flushAsync();

    expect(adapter.moveTabRight).not.toHaveBeenCalled();
    expect(controller.getState().reconciliation.operation?.operationId).not.toBe(
      staleOperationId
    );
  });
});
