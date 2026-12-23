import { describe, expect, test, vi } from "vitest";
import { createWindowController } from "../dist/src/window-controller.js";
import { ControllerEventKind } from "../dist/src/window-controller-contract.js";
import { MutationOutcomeKind } from "../dist/src/tab-mutation-policy.js";
import { createDeferred } from "./support/deterministic-operations.js";

const success = (details = {}) => ({
  kind: MutationOutcomeKind.SUCCESS,
  ...details,
});
const tab = (id, index, isAnchor = false) => ({ id, index, isAnchor });
const snapshot = (tabs) => ({ windowType: "normal", tabs });

async function flushAsync(turns = 30) {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
}

function adapter() {
  return {
    readWindowSnapshot: vi.fn(),
    createRightmostAnchor: vi.fn(async () => success({ tabId: 4 })),
    activateTab: vi.fn(async () => success()),
    moveTabRight: vi.fn(async () => success()),
    removeTabs: vi.fn(async () => success()),
  };
}

describe("active-anchor close replacement activation regression", () => {
  test("the first post-remove replacement activation does not cancel focused-anchor recovery", async () => {
    const chrome = adapter();
    const initialRead = createDeferred();
    chrome.readWindowSnapshot
      .mockImplementationOnce(() => initialRead.promise)
      .mockResolvedValueOnce(
        success({ snapshot: snapshot([tab(8, 0), tab(4, 1, true)]) })
      );
    const controller = createWindowController({ windowId: 10, adapter: chrome });
    controller.dispatch({
      kind: ControllerEventKind.BOOTSTRAP_SEEDED,
      observedRevision: 0,
      activeTabId: 3,
      anchorTabId: 3,
    });
    await flushAsync();
    vi.clearAllMocks();
    chrome.readWindowSnapshot
      .mockImplementationOnce(() => initialRead.promise)
      .mockResolvedValueOnce(
        success({ snapshot: snapshot([tab(8, 0), tab(4, 1, true)]) })
      );

    controller.dispatch({
      kind: ControllerEventKind.TAB_REMOVED,
      tabId: 3,
      isWindowClosing: false,
    });
    controller.dispatch({ kind: ControllerEventKind.TAB_ACTIVATED, tabId: 8 });

    initialRead.resolve(success({ snapshot: snapshot([tab(8, 0)]) }));
    await flushAsync();

    expect(chrome.createRightmostAnchor).toHaveBeenCalledWith(10, {
      active: false,
    });
    expect(chrome.activateTab).toHaveBeenCalledWith(10, 4, expect.any(Function));
  });

  test("a second newer activation still supersedes unresolved focused-anchor recovery", async () => {
    const chrome = adapter();
    const initialRead = createDeferred();
    chrome.readWindowSnapshot.mockImplementationOnce(() => initialRead.promise);
    const controller = createWindowController({ windowId: 10, adapter: chrome });
    controller.dispatch({
      kind: ControllerEventKind.BOOTSTRAP_SEEDED,
      observedRevision: 0,
      activeTabId: 3,
      anchorTabId: 3,
    });
    await flushAsync();
    vi.clearAllMocks();
    chrome.readWindowSnapshot.mockImplementationOnce(() => initialRead.promise);

    controller.dispatch({
      kind: ControllerEventKind.TAB_REMOVED,
      tabId: 3,
      isWindowClosing: false,
    });
    controller.dispatch({ kind: ControllerEventKind.TAB_ACTIVATED, tabId: 8 });
    controller.dispatch({ kind: ControllerEventKind.TAB_ACTIVATED, tabId: 9 });
    initialRead.resolve(success({ snapshot: snapshot([tab(9, 0)]) }));
    await flushAsync();

    expect(chrome.createRightmostAnchor).not.toHaveBeenCalled();
    expect(chrome.activateTab).not.toHaveBeenCalled();
    expect(controller.getState().activeTabId).toBe(9);
  });
});
