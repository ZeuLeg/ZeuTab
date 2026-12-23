import { describe, expect, test, vi } from "vitest";
import { createChromeAdapter } from "../dist/src/chrome-adapter.js";
import { createAnchorProvenance } from "../dist/src/anchor-provenance.js";
import { createWindowController } from "../dist/src/window-controller.js";
import { createWindowControllerRuntime } from "../dist/src/window-controller-runtime.js";
import { createWindowControllerSessionStore } from "../dist/src/window-controller-session.js";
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
  test.each([true, false])(
    "cold removal uses a stale session hint only where the bootstrap cannot establish that the removed tab was background (tab present: %s)",
    async (wasPresentAtBootstrap) => {
      const windowId = 10;
      const key = "windowState:10";
      const persisted = { [key]: { activeTabId: 1 } };
      const storageSession = {
        get: vi.fn(async (name) => ({ [name]: persisted[name] })),
        set: vi.fn(async (values) => Object.assign(persisted, values)),
        remove: vi.fn(async (name) => {
          delete persisted[name];
        }),
      };
      // The prior worker's active-tab update can fail and leave its old hint.
      const previousStore = createWindowControllerSessionStore({
        storageSession,
      });
      if (wasPresentAtBootstrap) {
        storageSession.set.mockRejectedValueOnce(
          new Error("session write failed")
        );
        await expect(
          previousStore.writeActiveTabHint(windowId, 2)
        ).rejects.toThrow("session write failed");
      }
      await previousStore.drain();
      const sessionStore = createWindowControllerSessionStore({
        storageSession,
      });
      const window = normalWindow(windowId, [
        ...(wasPresentAtBootstrap ? [tab(1, 0, windowId)] : []),
        tab(2, wasPresentAtBootstrap ? 1 : 0, windowId, { active: true }),
        tab(3, wasPresentAtBootstrap ? 2 : 1, windowId, {
          url: "chrome://newtab/",
        }),
      ]);
      const chromeApi = mockChrome([window]);
      const runtime = createWindowControllerRuntime({
        adapter: createChromeAdapter({ chromeApi }),
        sessionStore,
      });
      chromeApi.tabs.update.mockImplementation(async (id) => {
        for (const item of window.tabs) item.active = item.id === id;
        runtime.handleActivated({ windowId, tabId: id });
        return window.tabs.find((item) => item.id === id);
      });
      try {
        await runtime.bootstrapAllWindows();
        await sessionStore.drain();
        await flushAsync();
        expect(runtime.getControllerState(windowId)).toMatchObject({
          activeTabId: 2,
          anchorTabId: 3,
        });
        expect(persisted[key]).toEqual({ activeTabId: 1 });

        // In the first case, the live bootstrap proved tab 1 existed while
        // another tab was active. In the second case, bootstrap was already
        // post-removal, so the same hint can be valid cold-close evidence.
        window.tabs = window.tabs
          .filter((item) => item.id !== 1)
          .map((item, index) => ({ ...item, index }));
        await runtime.handleRemoved(1, { windowId, isWindowClosing: false });
        await flushAsync();

        if (wasPresentAtBootstrap) {
          expect(chromeApi.tabs.update).not.toHaveBeenCalled();
          expect(window.tabs.find((item) => item.active)?.id).toBe(2);
        } else {
          expect(chromeApi.tabs.update).toHaveBeenCalledExactlyOnceWith(3, {
            active: true,
          });
          expect(window.tabs.find((item) => item.active)?.id).toBe(3);
        }
      } finally {
        runtime.dispose();
        await sessionStore.drain();
      }
    }
  );

  test.each([true, false])(
    "a create retry does not create a duplicate when another anchor arrives during a drag lock (anchor arrives: %s)",
    async (anchorArrives) => {
      const windowId = 10;
      const window = normalWindow(windowId, [
        tab(1, 0, windowId, { active: true }),
      ]);
      const chromeApi = mockChrome([window]);
      const provenance = createAnchorProvenance();
      const retryPending = createDeferred();
      const releaseRetry = createDeferred();
      const adapter = createChromeAdapter({
        chromeApi,
        provenance,
        sleep: async () => {
          retryPending.resolve();
          await releaseRetry.promise;
        },
      });
      const runtime = createWindowControllerRuntime({
        adapter,
        provenance,
        sessionStore: createSessionStore(),
      });
      chromeApi.tabs.create
        .mockRejectedValueOnce(
          new Error(DOCUMENTED_TRANSIENT_TAB_EDIT_FRAGMENT)
        )
        .mockImplementation(async (options) => {
          const created = tab(3, window.tabs.length, windowId, {
            url: options.url,
          });
          window.tabs.push(created);
          runtime.handleCreated(created);
          return created;
        });
      chromeApi.tabs.remove.mockImplementation(async (ids) => {
        window.tabs = window.tabs
          .filter((item) => !ids.includes(item.id))
          .map((item, index) => ({ ...item, index }));
        for (const id of ids)
          void runtime.handleRemoved(id, { windowId, isWindowClosing: false });
      });
      try {
        await runtime.bootstrapAllWindows();
        await retryPending.promise;
        expect(chromeApi.tabs.create).toHaveBeenCalledTimes(1);
        if (anchorArrives) {
          const userTab = tab(2, 1, windowId, { url: "chrome://newtab/" });
          window.tabs.push(userTab);
          runtime.handleCreated(userTab);
        }
        releaseRetry.resolve();
        await flushAsync();
        await flushAsync();

        expect(chromeApi.tabs.create).toHaveBeenCalledTimes(
          anchorArrives ? 1 : 2
        );
        expect(chromeApi.tabs.remove).not.toHaveBeenCalled();
        expect(
          window.tabs
            .filter((item) => item.url === "chrome://newtab/")
            .map((item) => item.id)
        ).toEqual([anchorArrives ? 2 : 3]);
        expect(runtime.getControllerState(windowId)?.anchorTabId).toBe(
          anchorArrives ? 2 : 3
        );
      } finally {
        releaseRetry.resolve();
        runtime.dispose();
      }
    }
  );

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
