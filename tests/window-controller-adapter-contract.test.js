import { describe, expect, test, vi } from "vitest";
import { createChromeAdapter } from "../dist/src/chrome-adapter.js";
import {
  ControllerEffectKind,
  ControllerEventKind,
  createWindowControllerState,
  reduceWindowController,
} from "../dist/src/window-controller-contract.js";
import { MutationOutcomeKind } from "../dist/src/tab-mutation-policy.js";

function liveTab(id, index, windowId, extras = {}) {
  return { id, index, windowId, url: "https://example.com/", ...extras };
}

function liveWindow(id, tabs) {
  return { id, type: "normal", tabs };
}

function chromeForActivation(updateResult) {
  return {
    windows: {
      get: vi.fn().mockResolvedValue({ id: 10, type: "normal" }),
      getAll: vi.fn().mockResolvedValue([]),
    },
    tabs: {
      get: vi.fn(async (tabId) => ({ id: tabId, windowId: 10 })),
      update: vi.fn().mockResolvedValue(updateResult),
      create: vi.fn(),
      move: vi.fn(),
      remove: vi.fn(),
    },
  };
}

function readyState() {
  let state = createWindowControllerState();
  state = reduceWindowController(state, {
    kind: ControllerEventKind.BOOTSTRAP_SEEDED,
    observedRevision: 0,
    activeTabId: 1,
    anchorTabId: 3,
  }).state;
  return reduceWindowController(state, {
    kind: ControllerEventKind.RECONCILE_COMPLETED,
    operationId: state.reconciliation.operation.operationId,
    outcome: MutationOutcomeKind.SUCCESS,
    anchorTabId: 3,
  }).state;
}

describe("WindowController contract against production adapter boundary", () => {
  test("FocusKnownAnchor maps to direct activateTab and canonical success", async () => {
    const chromeApi = chromeForActivation({ id: 3, windowId: 10 });
    const adapter = createChromeAdapter({ chromeApi });
    let state = readyState();
    let result = reduceWindowController(state, {
      kind: ControllerEventKind.TAB_REMOVED,
      tabId: 1,
      isWindowClosing: false,
    });
    const focusEffect = result.effects[0];
    state = result.state;

    expect(focusEffect).toEqual(
      expect.objectContaining({
        kind: ControllerEffectKind.FOCUS_KNOWN_ANCHOR,
        tabId: 3,
      })
    );

    const adapterResult = await adapter.activateTab(10, focusEffect.tabId);
    expect(adapterResult.kind).toBe(MutationOutcomeKind.SUCCESS);
    expect(chromeApi.tabs.update).toHaveBeenCalledWith(3, { active: true });
    expect(chromeApi.tabs.get).not.toHaveBeenCalled();
    expect(chromeApi.windows.get).not.toHaveBeenCalled();

    result = reduceWindowController(state, {
      kind: ControllerEventKind.FOCUS_COMPLETED,
      operationId: focusEffect.operationId,
      outcome: adapterResult.kind,
    });
    expect(result.effects).toEqual([
      expect.objectContaining({ kind: ControllerEffectKind.RUN_RECONCILIATION }),
    ]);
  });

  test("post-result window mismatch becomes canonical tab-gone recovery", async () => {
    const chromeApi = chromeForActivation({ id: 3, windowId: 20 });
    const adapter = createChromeAdapter({ chromeApi });
    let state = readyState();
    let result = reduceWindowController(state, {
      kind: ControllerEventKind.TAB_REMOVED,
      tabId: 1,
      isWindowClosing: false,
    });
    const focusEffect = result.effects[0];
    state = result.state;

    const adapterResult = await adapter.activateTab(10, focusEffect.tabId);
    expect(adapterResult).toEqual({
      kind: MutationOutcomeKind.TAB_GONE,
      attempts: 1,
      reason: "tab-not-in-window",
    });

    result = reduceWindowController(state, {
      kind: ControllerEventKind.FOCUS_COMPLETED,
      operationId: focusEffect.operationId,
      outcome: adapterResult.kind,
    });
    expect(result.state.anchorTabId).toBeNull();
    expect(result.effects).toEqual([
      expect.objectContaining({
        kind: ControllerEffectKind.RECOVER_FOCUSED_ANCHOR,
      }),
    ]);
  });

  test("bootstrap snapshots preserve window identity outside planner payload", async () => {
    const first = liveWindow(10, [liveTab(1, 0, 10)]);
    const second = liveWindow(20, [
      liveTab(7, 0, 20, { url: "chrome://newtab/" }),
    ]);
    const chromeApi = chromeForActivation({ id: 3, windowId: 10 });
    chromeApi.windows.getAll.mockResolvedValue([second, first]);
    const adapter = createChromeAdapter({ chromeApi });

    const result = await adapter.readNormalWindowSnapshots();

    expect(result.kind).toBe(MutationOutcomeKind.SUCCESS);
    expect(result.windowSnapshots.map(({ windowId }) => windowId)).toEqual([20, 10]);
    expect(result.windowSnapshots[0].snapshot).toEqual({
      windowType: "normal",
      tabs: [{ id: 7, index: 0, isAnchor: true }],
    });
    expect(result.windowSnapshots[0].snapshot.windowId).toBeUndefined();
    expect(result.windowSnapshots[0].snapshot.activeTabId).toBeUndefined();
  });
});
