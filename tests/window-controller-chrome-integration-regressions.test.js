import { describe, expect, test, vi } from "vitest";
import { createChromeAdapter } from "../dist/src/chrome-adapter.js";
import { createWindowController } from "../dist/src/window-controller.js";
import { createWindowControllerRuntime } from "../dist/src/window-controller-runtime.js";
import { ControllerEventKind } from "../dist/src/window-controller-contract.js";
import { DOCUMENTED_TRANSIENT_TAB_EDIT_FRAGMENT } from "../dist/src/tab-mutation-policy.js";
import { createDeferred } from "./support/deterministic-operations.js";

function tab(
  id,
  index,
  windowId,
  { active = false, url = "about:blank" } = {}
) {
  return { id, index, windowId, active, url, pinned: false, groupId: -1 };
}

function normalWindow(id, tabs) {
  return { id, type: "normal", tabs };
}

function mockChrome(windows) {
  return {
    windows: {
      get: vi.fn(async (id) => windows.find((window) => window.id === id)),
      getAll: vi.fn(async () => windows),
    },
    tabs: {
      get: vi.fn(async (id) =>
        windows.flatMap((window) => window.tabs).find((item) => item.id === id)
      ),
      create: vi.fn(),
      update: vi.fn(),
      move: vi.fn(),
      remove: vi.fn(),
    },
  };
}

function createSessionStore() {
  return {
    readActiveTabHint: vi.fn(async () => null),
    seedActiveTabHint: vi.fn(async () => undefined),
    writeActiveTabHint: vi.fn(async () => undefined),
    clearWindow: vi.fn(async () => undefined),
  };
}

async function flushAsync() {
  for (let index = 0; index < 30; index += 1) await Promise.resolve();
}

describe("Chrome adapter and controller integration regressions", () => {
  test.each([
    [0, 3, 2],
    [1, 2, 1],
    [2, 4, 1],
  ])(
    "focus retry preserves newer observed activation (%s events)",
    async (activationEvents, expectedActive, expectedUpdates) => {
      const windowId = 10;
      const window = normalWindow(windowId, [
        tab(1, 0, windowId, { active: true }),
        tab(2, 1, windowId),
        tab(4, 2, windowId),
        tab(3, 3, windowId, { url: "chrome://newtab/" }),
      ]);
      const chromeApi = mockChrome([window]);
      const retryPending = createDeferred();
      const releaseRetry = createDeferred();
      const sleep = vi.fn(async () => {
        retryPending.resolve();
        await releaseRetry.promise;
      });
      const adapter = createChromeAdapter({ chromeApi, sleep });
      const controller = createWindowController({ windowId, adapter });
      function selectTab(id) {
        for (const item of window.tabs) item.active = item.id === id;
        controller.dispatch({
          kind: ControllerEventKind.TAB_ACTIVATED,
          tabId: id,
        });
      }

      chromeApi.tabs.update
        .mockRejectedValueOnce(
          new Error(DOCUMENTED_TRANSIENT_TAB_EDIT_FRAGMENT)
        )
        .mockImplementation(async (id) => {
          selectTab(id);
          return window.tabs.find((item) => item.id === id);
        });

      try {
        controller.dispatch({
          kind: ControllerEventKind.BOOTSTRAP_SEEDED,
          activeTabId: 1,
          anchorTabId: 3,
          observedRevision: 0,
        });
        await flushAsync();

        window.tabs = window.tabs.filter((item) => item.id !== 1);
        window.tabs.forEach((item, index) => {
          item.index = index;
        });
        controller.dispatch({
          kind: ControllerEventKind.TAB_REMOVED,
          tabId: 1,
          isWindowClosing: false,
        });
        await retryPending.promise;
        expect(chromeApi.tabs.update).toHaveBeenCalledExactlyOnceWith(3, {
          active: true,
        });

        // Chrome selects an adjacent tab on close, but the event may arrive
        // late. A retry can proceed without newer activation evidence. Once
        // any activation event arrives, it cannot be distinguished from user
        // intent, so the extension must not dispatch a second focus mutation.
        if (activationEvents === 0) window.tabs[0].active = true;
        if (activationEvents >= 1) selectTab(2);
        if (activationEvents >= 2) selectTab(4);
        expect(window.tabs.find((item) => item.active)?.id).toBe(
          activationEvents === 2 ? 4 : 2
        );

        releaseRetry.resolve();
        await flushAsync();

        expect(window.tabs.find((item) => item.active)?.id).toBe(
          expectedActive
        );
        expect(chromeApi.tabs.update).toHaveBeenCalledTimes(expectedUpdates);
        expect(controller.getState().activeTabId).toBe(expectedActive);
        expect(controller.getState().focusOperation).toBeNull();
      } finally {
        releaseRetry.resolve();
        controller.dispatch({ kind: ControllerEventKind.WINDOW_REMOVED });
      }
    }
  );

  test.each([false, true])(
    "a healthy normal window initializes without further browser events (transient empty peer: %s)",
    async (hasEmptyPeer) => {
      vi.useFakeTimers();
      const healthy = normalWindow(20, [
        tab(7, 0, 20, { active: true }),
        tab(9, 1, 20, { url: "chrome://newtab/" }),
      ]);
      const empty = normalWindow(10, []);
      const chromeApi = mockChrome([healthy]);
      if (hasEmptyPeer) {
        chromeApi.windows.getAll.mockResolvedValueOnce([empty, healthy]);
      }
      const sessionStore = createSessionStore();
      const runtime = createWindowControllerRuntime({
        adapter: createChromeAdapter({ chromeApi }),
        sessionStore,
        logger: { warn: vi.fn() },
      });

      try {
        await runtime.bootstrapAllWindows();
        expect(runtime.hasController(20)).toBe(true);
        // Allow bounded automatic recovery without calling bootstrap again or
        // sending an unrelated Chrome event. Fake timers avoid wall-clock races.
        await vi.advanceTimersByTimeAsync(1000);
        await flushAsync();

        expect(runtime.hasController(20)).toBe(true);
        expect(runtime.getControllerState(20)?.activeTabId).toBe(7);
        expect(runtime.hasController(10)).toBe(false);
        expect(sessionStore.seedActiveTabHint).toHaveBeenCalledWith(20, 7);
        expect(sessionStore.seedActiveTabHint).not.toHaveBeenCalledWith(
          10,
          expect.anything()
        );
        expect(chromeApi.tabs.create).not.toHaveBeenCalled();
        expect(chromeApi.tabs.update).not.toHaveBeenCalled();
        expect(chromeApi.tabs.remove).not.toHaveBeenCalled();
      } finally {
        runtime.dispose();
        vi.useRealTimers();
      }
    }
  );

  test.each(["recovers", "persistently invalid", "disposed"])(
    "partial startup retries are bounded and cancel on disposal (%s)",
    async (scenario) => {
      vi.useFakeTimers();
      const healthy = normalWindow(20, [
        tab(7, 0, 20, { active: true }),
        tab(9, 1, 20, { url: "chrome://newtab/" }),
      ]);
      const peer = normalWindow(10, []);
      const chromeApi = mockChrome([peer, healthy]);
      const sessionStore = createSessionStore();
      const runtime = createWindowControllerRuntime({
        adapter: createChromeAdapter({ chromeApi }),
        sessionStore,
        logger: { warn: vi.fn() },
      });

      try {
        await runtime.bootstrapAllWindows();
        expect(runtime.hasController(20)).toBe(true);
        expect(runtime.hasController(10)).toBe(false);
        if (scenario === "recovers") {
          peer.tabs = [
            tab(1, 0, 10, { active: true }),
            tab(3, 1, 10, { url: "chrome://newtab/" }),
          ];
        } else if (scenario === "disposed") {
          runtime.dispose();
        }
        await vi.advanceTimersByTimeAsync(1000);
        await flushAsync();

        expect(chromeApi.windows.getAll).toHaveBeenCalledTimes(
          scenario === "disposed" ? 1 : scenario === "recovers" ? 2 : 3
        );
        expect(runtime.hasController(10)).toBe(scenario === "recovers");
        expect(
          sessionStore.seedActiveTabHint.mock.calls.filter(([id]) => id === 20)
        ).toEqual([[20, 7]]);
        expect(chromeApi.tabs.update).not.toHaveBeenCalled();
        expect(chromeApi.tabs.remove).not.toHaveBeenCalled();
      } finally {
        runtime.dispose();
        vi.useRealTimers();
      }
    }
  );
});
