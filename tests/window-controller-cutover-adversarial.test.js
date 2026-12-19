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
const tab = (id, index, isAnchor = false) => ({ id, index, isAnchor });
const snapshot = (tabs) => ({ windowType: "normal", tabs });

function createAdapter() {
  return {
    readWindowSnapshot: vi.fn(async () =>
      success({ snapshot: snapshot([tab(8, 0), tab(4, 1, true)]) })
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
  const controller = createWindowController({ windowId: WINDOW_ID, adapter });
  controller.dispatch({
    kind: ControllerEventKind.BOOTSTRAP_SEEDED,
    observedRevision: 0,
    activeTabId: 3,
    anchorTabId: 3,
  });
  await flushAsync();
  vi.clearAllMocks();
  return controller;
}

describe("WindowController cutover adversarial ownership", () => {
  test("new structural evidence prevents focused recovery from dispatching a mutation based on an older snapshot", async () => {
    const adapter = createAdapter();
    const controller = await readyController(adapter);
    const recoveryRead = createDeferred();

    adapter.readWindowSnapshot.mockImplementationOnce(() => recoveryRead.promise);

    controller.dispatch({
      kind: ControllerEventKind.TAB_REMOVED,
      tabId: 3,
      isWindowClosing: false,
    });
    await flushAsync();
    expect(adapter.readWindowSnapshot).toHaveBeenCalledTimes(1);

    // The recovery read observed a structure with no anchor, but before its
    // continuation can cross the next Chrome mutation boundary a newer
    // structural event becomes controller-visible.
    recoveryRead.resolve(success({ snapshot: snapshot([tab(8, 0)]) }));
    controller.dispatch({ kind: ControllerEventKind.TAB_CREATED });
    await flushAsync();

    // Recovery must abandon the stale create. Fresh reconciliation may read
    // live state, but only that newer observation may authorize mutation.
    expect(adapter.createRightmostAnchor).not.toHaveBeenCalled();
    expect(adapter.readWindowSnapshot).toHaveBeenCalledTimes(2);
  });
});
