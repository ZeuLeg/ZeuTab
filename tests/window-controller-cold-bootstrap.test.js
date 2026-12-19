import { describe, expect, test } from "vitest";
import {
  ControllerEffectKind,
  ControllerEventKind,
  createWindowControllerState,
  reduceWindowController,
} from "../dist/src/window-controller-contract.js";

const step = (state, event) => reduceWindowController(state, event);

describe("WindowController cold-wake removal policy", () => {
  test("matching recovery hint can restore remove-first active-close intent after one replacement activation", () => {
    let result = step(createWindowControllerState(), {
      kind: ControllerEventKind.TAB_REMOVED,
      tabId: 1,
      isWindowClosing: false,
    });
    expect(result.effects).toEqual([]);

    result = step(result.state, {
      kind: ControllerEventKind.TAB_ACTIVATED,
      tabId: 2,
    });
    result = step(result.state, {
      kind: ControllerEventKind.BOOTSTRAP_SEEDED,
      observedRevision: 0,
      activeTabId: 2,
      anchorTabId: null,
    });
    expect(result.effects.map((effect) => effect.kind)).toEqual([
      ControllerEffectKind.RUN_RECONCILIATION,
    ]);

    result = step(result.state, {
      kind: ControllerEventKind.COLD_REMOVAL_HINT,
      tabId: 1,
    });
    expect(result.effects).toEqual([
      expect.objectContaining({
        kind: ControllerEffectKind.RECOVER_FOCUSED_ANCHOR,
        causeRemovedTabId: 1,
      }),
    ]);
  });

  test("activation-before-removal does not create a cold active-close candidate", () => {
    let result = step(createWindowControllerState(), {
      kind: ControllerEventKind.TAB_ACTIVATED,
      tabId: 2,
    });
    result = step(result.state, {
      kind: ControllerEventKind.TAB_REMOVED,
      tabId: 1,
      isWindowClosing: false,
    });
    result = step(result.state, {
      kind: ControllerEventKind.BOOTSTRAP_SEEDED,
      observedRevision: 0,
      activeTabId: 2,
      anchorTabId: null,
    });
    result = step(result.state, {
      kind: ControllerEventKind.COLD_REMOVAL_HINT,
      tabId: 1,
    });

    expect(
      result.effects.some((effect) =>
        [
          ControllerEffectKind.FOCUS_KNOWN_ANCHOR,
          ControllerEffectKind.RECOVER_FOCUSED_ANCHOR,
        ].includes(effect.kind)
      )
    ).toBe(false);
  });

  test("a second newer activation invalidates unresolved cold removal recovery", () => {
    let result = step(createWindowControllerState(), {
      kind: ControllerEventKind.TAB_REMOVED,
      tabId: 1,
      isWindowClosing: false,
    });
    result = step(result.state, {
      kind: ControllerEventKind.TAB_ACTIVATED,
      tabId: 2,
    });
    result = step(result.state, {
      kind: ControllerEventKind.TAB_ACTIVATED,
      tabId: 4,
    });
    result = step(result.state, {
      kind: ControllerEventKind.BOOTSTRAP_SEEDED,
      observedRevision: 0,
      activeTabId: 4,
      anchorTabId: null,
    });
    result = step(result.state, {
      kind: ControllerEventKind.COLD_REMOVAL_HINT,
      tabId: 1,
    });

    expect(result.state.pendingColdRemoval).toBeNull();
    expect(
      result.effects.some((effect) =>
        effect.kind === ControllerEffectKind.FOCUS_KNOWN_ANCHOR ||
        effect.kind === ControllerEffectKind.RECOVER_FOCUSED_ANCHOR
      )
    ).toBe(false);
  });
});
