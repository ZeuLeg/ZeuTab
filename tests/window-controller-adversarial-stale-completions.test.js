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

describe("WindowController stale terminal completions", () => {
  test("newer activation prevents an older focus window-gone completion from closing the controller", async () => {
    const adapter = createAdapter();
    const controller = await readyController(adapter);
    const activation = createDeferred();
    adapter.activateTab.mockImplementationOnce(() => activation.promise);

    controller.dispatch({
      kind: ControllerEventKind.TAB_REMOVED,
      tabId: 1,
      isWindowClosing: false,
    });
    expect(adapter.activateTab).toHaveBeenCalledWith(WINDOW_ID, 3, expect.any(Function));

    controller.dispatch({ kind: ControllerEventKind.TAB_ACTIVATED, tabId: 2 });
    activation.resolve(outcome(MutationOutcomeKind.WINDOW_GONE));
    await flushAsync();

    expect(controller.getState().phase).toBe(ControllerPhase.READY);
    expect(controller.getState().activeTabId).toBe(2);
    expect(controller.getState().focusOperation).toBeNull();
  });

  test("newer structural evidence prevents an older reconciliation window-gone result from closing the controller", async () => {
    const adapter = createAdapter();
    const controller = await readyController(adapter);
    const staleRead = createDeferred();
    const freshRead = createDeferred();
    adapter.readWindowSnapshot
      .mockImplementationOnce(() => staleRead.promise)
      .mockImplementationOnce(() => freshRead.promise);

    controller.dispatch({ kind: ControllerEventKind.RECONCILIATION_REQUESTED });
    await flushAsync();
    controller.dispatch({ kind: ControllerEventKind.TAB_CREATED });

    staleRead.resolve(outcome(MutationOutcomeKind.WINDOW_GONE));
    await flushAsync();

    expect(controller.getState().phase).toBe(ControllerPhase.READY);
    expect(adapter.readWindowSnapshot).toHaveBeenCalledTimes(2);
  });
});
