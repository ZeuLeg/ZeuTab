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

describe("WindowController adversarial focus races", () => {
  test("a second newer activation during recovery mutation permits no stale validation or activation", async () => {
    const adapter = createAdapter();
    const controller = await readyController(adapter, {
      activeTabId: 3,
      anchorTabId: 3,
    });
    const create = createDeferred();
    const freshReconciliationRead = createDeferred();
    adapter.readWindowSnapshot
      .mockResolvedValueOnce(success({ snapshot: snapshot([tab(8, 0)]) }))
      .mockImplementationOnce(() => freshReconciliationRead.promise);
    adapter.createRightmostAnchor.mockImplementationOnce(() => create.promise);

    controller.dispatch({
      kind: ControllerEventKind.TAB_REMOVED,
      tabId: 3,
      isWindowClosing: false,
    });
    await flushAsync();
    expect(adapter.createRightmostAnchor).toHaveBeenCalledTimes(1);

    // One post-remove activation is the bounded ambiguity allowance for Chrome's
    // currently characterized replacement activation. A second one is newer
    // evidence and must supersede unresolved recovery work.
    controller.dispatch({ kind: ControllerEventKind.TAB_ACTIVATED, tabId: 8 });
    controller.dispatch({ kind: ControllerEventKind.TAB_ACTIVATED, tabId: 9 });
    create.resolve(success({ tabId: 4 }));
    await flushAsync();

    // The second read belongs to the fresh reconciliation requested by the
    // removal, not to stale focus recovery after the already-dispatched create.
    expect(adapter.readWindowSnapshot).toHaveBeenCalledTimes(2);
    expect(adapter.activateTab).not.toHaveBeenCalled();
    expect(controller.getState().activeTabId).toBe(9);
  });

  test("a second newer activation during final recovery validation prevents anchor activation", async () => {
    const adapter = createAdapter();
    const controller = await readyController(adapter, {
      activeTabId: 3,
      anchorTabId: 3,
    });
    const finalRead = createDeferred();
    adapter.readWindowSnapshot
      .mockResolvedValueOnce(success({ snapshot: snapshot([tab(8, 0)]) }))
      .mockImplementationOnce(() => finalRead.promise);
    adapter.createRightmostAnchor.mockResolvedValueOnce(success({ tabId: 4 }));

    controller.dispatch({
      kind: ControllerEventKind.TAB_REMOVED,
      tabId: 3,
      isWindowClosing: false,
    });
    await flushAsync();
    expect(adapter.readWindowSnapshot).toHaveBeenCalledTimes(2);

    controller.dispatch({ kind: ControllerEventKind.TAB_ACTIVATED, tabId: 8 });
    controller.dispatch({ kind: ControllerEventKind.TAB_ACTIVATED, tabId: 9 });
    finalRead.resolve(
      success({ snapshot: snapshot([tab(9, 0), tab(4, 1, true)]) })
    );
    await flushAsync();

    expect(adapter.activateTab).not.toHaveBeenCalled();
    expect(controller.getState().activeTabId).toBe(9);
  });

  test("newer activation while recovery activation is already dispatched cannot cancel Chrome but suppresses stale state", async () => {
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

    controller.dispatch({ kind: ControllerEventKind.TAB_ACTIVATED, tabId: 8 });
    activation.resolve({ kind: MutationOutcomeKind.WINDOW_GONE });
    await flushAsync();

    expect(adapter.activateTab).toHaveBeenCalledTimes(1);
    expect(controller.getState().phase).toBe(ControllerPhase.READY);
    expect(controller.getState().activeTabId).toBe(8);
  });

  test.each([
    ["synchronous throw", () => { throw new Error("adapter exploded"); }],
    ["rejected promise", () => Promise.reject(new Error("adapter rejected"))],
    ["malformed result", async () => ({ unexpected: true })],
  ])("direct focus normalizes %s without leaking adapter errors", async (_name, implementation) => {
    const adapter = createAdapter();
    const controller = await readyController(adapter);
    adapter.activateTab.mockImplementationOnce(implementation);

    expect(() =>
      controller.dispatch({
        kind: ControllerEventKind.TAB_REMOVED,
        tabId: 1,
        isWindowClosing: false,
      })
    ).not.toThrow();
    await flushAsync();

    expect(controller.getState().phase).toBe(ControllerPhase.READY);
    expect(controller.getState().focusOperation).toBeNull();
    expect(adapter.readWindowSnapshot).toHaveBeenCalled();
  });
});
