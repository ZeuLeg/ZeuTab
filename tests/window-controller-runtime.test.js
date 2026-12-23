import { describe, expect, test, vi } from "vitest";
import { createWindowControllerRuntime } from "../dist/src/window-controller-runtime.js";
import { MutationOutcomeKind } from "../dist/src/tab-mutation-policy.js";
import { createDeferred } from "./support/deterministic-operations.js";

const success = (details = {}) => ({
  kind: MutationOutcomeKind.SUCCESS,
  ...details,
});

function tab(id, index, isAnchor = false) {
  return { id, index, isAnchor };
}

function snapshot(tabs, windowType = "normal") {
  return { windowType, tabs };
}

function validSnapshot(activeTabId = 1, anchorTabId = 3) {
  return snapshot([
    tab(activeTabId, 0),
    tab(anchorTabId, 1, true),
  ]);
}

function bootstrap(windowId, activeTabId = 1, anchorTabId = 3) {
  return {
    windowId,
    activeTabId,
    snapshot: validSnapshot(activeTabId, anchorTabId),
  };
}

function createAdapter(overrides = {}) {
  return {
    readNormalWindowBootstraps: vi.fn(async () => success({ windowBootstraps: [] })),
    readWindowBootstrap: vi.fn(async (windowId) =>
      success({
        activeTabId: 1,
        snapshot: validSnapshot(1, windowId + 100),
      })
    ),
    readWindowSnapshot: vi.fn(async (windowId) =>
      success({ snapshot: validSnapshot(1, windowId + 100) })
    ),
    createRightmostAnchor: vi.fn(async () => success({ tabId: 99 })),
    activateTab: vi.fn(async () => success()),
    moveTabRight: vi.fn(async () => success()),
    removeTabs: vi.fn(async () => success()),
    removeOrphanedAnchor: vi.fn(async () => success({ removed: false })),
    readTabAnchorStatus: vi.fn(async () => success({ isAnchor: false, windowId: 20 })),
    ...overrides,
  };
}

function createSessionStore(overrides = {}) {
  return {
    readActiveTabHint: vi.fn(async () => null),
    seedActiveTabHint: vi.fn(async () => undefined),
    writeActiveTabHint: vi.fn(async () => undefined),
    clearWindow: vi.fn(async () => undefined),
    ...overrides,
  };
}

async function flushAsync(turns = 30) {
  for (let index = 0; index < turns; index += 1) {
    await Promise.resolve();
  }
}

describe("WindowController production runtime", () => {
  test("an active tab replacement advances cached identity and recovery hint without stealing focus", async () => {
    let activeId = 1;
    const adapter = createAdapter({
      readNormalWindowBootstraps: vi.fn(async () => success({ windowBootstraps: [bootstrap(10, 1, 3)] })),
      readWindowSnapshot: vi.fn(async () => success({ snapshot: validSnapshot(activeId, 3) })),
      readTabAnchorStatus: vi.fn(async () => success({ windowId: 10, isAnchor: false, active: true })),
    });
    const sessionStore = createSessionStore();
    const runtime = createWindowControllerRuntime({ adapter, sessionStore });
    await runtime.bootstrapAllWindows();
    await flushAsync();
    activeId = 5;
    runtime.handleReplaced(5, 1);
    expect(runtime.getControllerState(10)?.activeTabId).toBe(5);
    expect(sessionStore.writeActiveTabHint).toHaveBeenCalledWith(10, 5);
    await flushAsync();
    expect(adapter.activateTab).not.toHaveBeenCalled();
    // A late old-ID notification cannot undo the new identity or act as a close.
    runtime.handleActivated({ windowId: 10, tabId: 1 });
    await runtime.handleRemoved(1, { windowId: 10, isWindowClosing: false });
    expect(runtime.getControllerState(10)?.activeTabId).toBe(5);
    expect(adapter.activateTab).not.toHaveBeenCalled();
    await runtime.handleRemoved(5, { windowId: 10, isWindowClosing: false });
    await flushAsync();
    expect(adapter.activateTab).toHaveBeenCalledWith(10, 3, expect.any(Function));
  });

  test("an anchor replacement invalidates the cached anchor and repairs from live state", async () => {
    let anchorId = 3;
    const adapter = createAdapter({
      readNormalWindowBootstraps: vi.fn(async () => success({ windowBootstraps: [bootstrap(10, 1, 3)] })),
      readWindowSnapshot: vi.fn(async () => success({ snapshot: validSnapshot(1, anchorId) })),
      readTabAnchorStatus: vi.fn(async () => success({ windowId: 10, isAnchor: true, active: false })),
    });
    const runtime = createWindowControllerRuntime({ adapter, sessionStore: createSessionStore() });
    await runtime.bootstrapAllWindows();
    await flushAsync();
    anchorId = 6;
    runtime.handleReplaced(6, 3);
    expect(runtime.getControllerState(10)?.anchorTabId).toBeNull();
    await flushAsync();
    expect(runtime.getControllerState(10)?.anchorTabId).toBe(6);
    expect(runtime.getControllerState(10)?.activeTabId).toBe(1);
    expect(adapter.activateTab).not.toHaveBeenCalled();
  });

  test("replacement in an initially unknown window validates it and refreshes an active hint", async () => {
    const adapter = createAdapter({
      readTabAnchorStatus: vi.fn(async () => success({ windowId: 10, isAnchor: false, active: true })),
      readWindowBootstrap: vi.fn(async () => success({ activeTabId: 5, snapshot: validSnapshot(5, 3) })),
      readWindowSnapshot: vi.fn(async () => success({ snapshot: validSnapshot(5, 3) })),
    });
    const sessionStore = createSessionStore();
    const runtime = createWindowControllerRuntime({ adapter, sessionStore });
    await runtime.bootstrapAllWindows();
    runtime.handleReplaced(5, 1);
    await flushAsync(80);
    expect(runtime.hasController(10)).toBe(true);
    expect(runtime.getControllerState(10)?.activeTabId).toBe(5);
    expect(sessionStore.writeActiveTabHint).toHaveBeenCalledWith(10, 5);
    expect(adapter.activateTab).not.toHaveBeenCalled();
  });

  test("a delayed replacement lookup cannot overwrite a newer activation", async () => {
    const lookup = createDeferred();
    const adapter = createAdapter({
      readNormalWindowBootstraps: vi.fn(async () => success({ windowBootstraps: [bootstrap(10, 1, 3)] })),
      readWindowSnapshot: vi.fn(async () => success({ snapshot: validSnapshot(7, 3) })),
      readTabAnchorStatus: vi.fn(() => lookup.promise),
    });
    const sessionStore = createSessionStore();
    const runtime = createWindowControllerRuntime({ adapter, sessionStore });
    await runtime.bootstrapAllWindows();
    await flushAsync();
    runtime.handleReplaced(5, 1);
    runtime.handleActivated({ windowId: 10, tabId: 7 });
    lookup.resolve(success({ windowId: 10, isAnchor: false, active: true }));
    await flushAsync(80);
    expect(runtime.getControllerState(10)?.activeTabId).toBe(7);
    expect(sessionStore.writeActiveTabHint.mock.calls.at(-1)).toEqual([10, 7]);
    expect(adapter.activateTab).not.toHaveBeenCalled();
  });

  test("a delayed lookup for an initially uncached replaced tab cannot override a newer selection", async () => {
    const lookup = createDeferred();
    const adapter = createAdapter({
      readNormalWindowBootstraps: vi.fn(async () => success({ windowBootstraps: [bootstrap(10, 1, 3)] })),
      readWindowSnapshot: vi.fn(async () => success({ snapshot: validSnapshot(7, 3) })),
      readTabAnchorStatus: vi.fn(() => lookup.promise),
    });
    const sessionStore = createSessionStore();
    const runtime = createWindowControllerRuntime({ adapter, sessionStore });
    await runtime.bootstrapAllWindows();
    await flushAsync();
    runtime.handleReplaced(5, 2);
    runtime.handleActivated({ windowId: 10, tabId: 7 });
    lookup.resolve(success({ windowId: 10, isAnchor: false, active: true }));
    await flushAsync(80);
    expect(runtime.getControllerState(10)?.activeTabId).toBe(7);
    expect(sessionStore.writeActiveTabHint).not.toHaveBeenCalledWith(10, 5);
    expect(adapter.activateTab).not.toHaveBeenCalled();
  });

  test("an unknown replacement in a popup cannot trigger mutation or write a hint", async () => {
    const adapter = createAdapter({
      readTabAnchorStatus: vi.fn(async () => success({ windowId: 10, isAnchor: false, active: true })),
      readWindowBootstrap: vi.fn(async () => success({ activeTabId: 5, snapshot: snapshot([tab(5, 0)], "popup") })),
    });
    const sessionStore = createSessionStore();
    const runtime = createWindowControllerRuntime({ adapter, sessionStore });
    runtime.handleReplaced(5, 1);
    await flushAsync(80);
    expect(runtime.hasController(10)).toBe(false);
    expect(sessionStore.writeActiveTabHint).not.toHaveBeenCalled();
    expect(adapter.createRightmostAnchor).not.toHaveBeenCalled();
    expect(adapter.activateTab).not.toHaveBeenCalled();
  });

  test("a replacement becoming obsolete while its lookup is pending cannot create a controller", async () => {
    const lookup = createDeferred();
    const adapter = createAdapter({ readTabAnchorStatus: vi.fn(() => lookup.promise) });
    const runtime = createWindowControllerRuntime({ adapter, sessionStore: createSessionStore() });
    runtime.handleReplaced(5, 1);
    runtime.handleWindowRemoved(10);
    lookup.resolve(success({ windowId: 10, isAnchor: false, active: true }));
    await flushAsync(80);
    expect(runtime.hasController(10)).toBe(false);
    expect(adapter.createRightmostAnchor).not.toHaveBeenCalled();
  });

  test("a cold replacement lookup is ignored if its added tab is removed before completion", async () => {
    const lookup = createDeferred();
    const adapter = createAdapter({
      readTabAnchorStatus: vi.fn(() => lookup.promise),
      readWindowBootstrap: vi.fn(async () => success({ activeTabId: 7, snapshot: validSnapshot(7, 3) })),
      readWindowSnapshot: vi.fn(async () => success({ snapshot: validSnapshot(7, 3) })),
    });
    const sessionStore = createSessionStore();
    const runtime = createWindowControllerRuntime({ adapter, sessionStore });
    runtime.handleReplaced(5, 1);
    await runtime.handleRemoved(5, { windowId: 10, isWindowClosing: false });
    lookup.resolve(success({ windowId: 10, isAnchor: false, active: true }));
    await flushAsync(80);
    expect(runtime.getControllerState(10)?.activeTabId).not.toBe(5);
    expect(sessionStore.writeActiveTabHint).not.toHaveBeenCalledWith(10, 5);
    expect(adapter.activateTab).not.toHaveBeenCalled();
  });

  test("replacement protects both IDs and discards late completion of the first link of a replacement chain", async () => {
    const lookup = createDeferred();
    const provenance = { removed: vi.fn() };
    const adapter = createAdapter({
      readTabAnchorStatus: vi.fn()
        .mockReturnValueOnce(lookup.promise)
        .mockResolvedValueOnce(success({ windowId: 10, isAnchor: false, active: true })),
      readWindowBootstrap: vi.fn(async () => success({ activeTabId: 6, snapshot: validSnapshot(6, 3) })),
      readWindowSnapshot: vi.fn(async () => success({ snapshot: validSnapshot(6, 3) })),
    });
    const sessionStore = createSessionStore();
    const runtime = createWindowControllerRuntime({ adapter, sessionStore, provenance });
    runtime.handleReplaced(5, 1);
    runtime.handleReplaced(6, 5);
    await flushAsync(80);
    lookup.resolve(success({ windowId: 10, isAnchor: false, active: true }));
    await flushAsync(80);
    expect(provenance.removed.mock.calls).toEqual([[1], [5], [5], [6]]);
    expect(runtime.getControllerState(10)?.activeTabId).toBe(6);
    expect(sessionStore.writeActiveTabHint).not.toHaveBeenCalledWith(10, 5);
    expect(adapter.activateTab).not.toHaveBeenCalled();
  });

  test("a replaced tab loses any pending detach cleanup authority", async () => {
    const adapter = createAdapter({
      readNormalWindowBootstraps: vi.fn(async () => success({ windowBootstraps: [bootstrap(10, 1, 3), bootstrap(20, 7, 9)] })),
    });
    const runtime = createWindowControllerRuntime({ adapter, sessionStore: createSessionStore() });
    await runtime.bootstrapAllWindows();
    await flushAsync();
    runtime.handleDetached(1, { oldWindowId: 10, oldPosition: 0 });
    runtime.handleReplaced(5, 1);
    runtime.handleAttached(1, { newWindowId: 20, newPosition: 0 });
    await flushAsync(80);
    expect(adapter.removeOrphanedAnchor).not.toHaveBeenCalled();
  });


  test("detach of the last content tab asks the adapter to clean the source window", async () => {
    const adapter = createAdapter({
      readNormalWindowBootstraps: vi.fn(async () =>
        success({ windowBootstraps: [bootstrap(10, 1, 3), bootstrap(20, 7, 9)] })
      ),
    });
    const runtime = createWindowControllerRuntime({
      adapter,
      sessionStore: createSessionStore(),
    });
    await runtime.bootstrapAllWindows();
    await flushAsync();

    runtime.handleDetached(1, { oldWindowId: 10, oldPosition: 0 });
    await flushAsync();
    expect(adapter.removeOrphanedAnchor).not.toHaveBeenCalled();
    runtime.handleAttached(1, { newWindowId: 20, newPosition: 0 });
    await flushAsync();
    expect(adapter.readTabAnchorStatus).toHaveBeenCalledWith(1);
    expect(adapter.removeOrphanedAnchor).toHaveBeenCalledWith(10);
    expect(adapter.removeOrphanedAnchor).not.toHaveBeenCalledWith(20);
  });

  test("moving the known anchor does not close an intentional blank window", async () => {
    const adapter = createAdapter({
      readNormalWindowBootstraps: vi.fn(async () =>
        success({ windowBootstraps: [bootstrap(10, 1, 3)] })
      ),
      readWindowSnapshot: vi.fn(async () =>
        success({ snapshot: validSnapshot(1, 3) })
      ),
    });
    const runtime = createWindowControllerRuntime({
      adapter,
      sessionStore: createSessionStore(),
    });
    await runtime.bootstrapAllWindows();
    await flushAsync();

    runtime.handleDetached(3, { oldWindowId: 10, oldPosition: 1 });
    runtime.handleAttached(3, { newWindowId: 20, newPosition: 0 });
    await flushAsync();
    expect(adapter.removeOrphanedAnchor).not.toHaveBeenCalled();
  });

  test("unvalidated detached windows never invoke destructive cleanup", async () => {
    const pending = createDeferred();
    const adapter = createAdapter({
      readWindowBootstrap: vi.fn(() => pending.promise),
    });
    const runtime = createWindowControllerRuntime({
      adapter,
      sessionStore: createSessionStore(),
    });
    await runtime.bootstrapAllWindows();
    runtime.handleDetached(1, { oldWindowId: 77, oldPosition: 0 });
    await flushAsync();
    expect(adapter.removeOrphanedAnchor).not.toHaveBeenCalled();
    pending.resolve(success({ activeTabId: 3, snapshot: snapshot([tab(3, 0, true)]) }));
    await flushAsync();
    expect(adapter.removeOrphanedAnchor).not.toHaveBeenCalled();
  });

  test("an unseeded detached source is validated after the move completes", async () => {
    const pending = createDeferred();
    const adapter = createAdapter({
      readWindowBootstrap: vi.fn((windowId) =>
        windowId === 77
          ? pending.promise
          : Promise.resolve(success({ activeTabId: 1, snapshot: validSnapshot(1, 3) }))
      ),
    });
    const runtime = createWindowControllerRuntime({
      adapter,
      sessionStore: createSessionStore(),
    });
    await runtime.bootstrapAllWindows();

    runtime.handleDetached(1, { oldWindowId: 77, oldPosition: 0 });
    runtime.handleAttached(1, { newWindowId: 20, newPosition: 0 });
    await flushAsync();
    expect(adapter.removeOrphanedAnchor).not.toHaveBeenCalled();

    pending.resolve(success({ activeTabId: 3, snapshot: snapshot([tab(3, 0, true)]) }));
    await flushAsync(80);
    expect(adapter.removeOrphanedAnchor).toHaveBeenCalledWith(77);
  });

  test("a moved New Tab cannot close an intentionally blank source window", async () => {
    const adapter = createAdapter({
      readTabAnchorStatus: vi.fn(async () => success({ isAnchor: true, windowId: 20 })),
      readNormalWindowBootstraps: vi.fn(async () =>
        success({ windowBootstraps: [bootstrap(10, 1, 3), bootstrap(20, 7, 9)] })
      ),
    });
    const runtime = createWindowControllerRuntime({
      adapter,
      sessionStore: createSessionStore(),
    });
    await runtime.bootstrapAllWindows();
    await flushAsync();
    runtime.handleDetached(55, { oldWindowId: 10, oldPosition: 0 });
    runtime.handleAttached(55, { newWindowId: 20, newPosition: 0 });
    await flushAsync();
    expect(adapter.removeOrphanedAnchor).not.toHaveBeenCalled();
  });

  test("one bounded second cleanup handles exhausted drag editing restrictions", async () => {
    const adapter = createAdapter({
      readNormalWindowBootstraps: vi.fn(async () =>
        success({ windowBootstraps: [bootstrap(10, 1, 3), bootstrap(20, 7, 9)] })
      ),
      removeOrphanedAnchor: vi
        .fn()
        .mockResolvedValueOnce({ kind: MutationOutcomeKind.TRANSIENT_EXHAUSTED })
        .mockResolvedValueOnce(success({ removed: true })),
    });
    const runtime = createWindowControllerRuntime({
      adapter,
      sessionStore: createSessionStore(),
    });
    await runtime.bootstrapAllWindows();
    await flushAsync();
    runtime.handleDetached(1, { oldWindowId: 10, oldPosition: 0 });
    runtime.handleAttached(1, { newWindowId: 20, newPosition: 0 });
    await flushAsync();
    expect(adapter.removeOrphanedAnchor.mock.calls).toEqual([[10], [10]]);
  });

  test("a fresh tab arriving in source is respected by adapter before cleanup", async () => {
    const adapter = createAdapter({
      readNormalWindowBootstraps: vi.fn(async () =>
        success({ windowBootstraps: [bootstrap(10, 1, 3), bootstrap(20, 7, 9)] })
      ),
      removeOrphanedAnchor: vi.fn(async () => success({ removed: false })),
    });
    const runtime = createWindowControllerRuntime({
      adapter,
      sessionStore: createSessionStore(),
    });
    await runtime.bootstrapAllWindows();
    await flushAsync();
    runtime.handleDetached(1, { oldWindowId: 10, oldPosition: 0 });
    runtime.handleAttached(1, { newWindowId: 20, newPosition: 0 });
    await flushAsync();
    expect(adapter.removeOrphanedAnchor).toHaveBeenCalledTimes(1);
  });

  test("bootstraps one controller per live normal window from validated active identity", async () => {
    const adapter = createAdapter({
      readNormalWindowBootstraps: vi.fn(async () =>
        success({
          windowBootstraps: [bootstrap(10, 1, 3), bootstrap(20, 7, 9)],
        })
      ),
      readWindowSnapshot: vi.fn(async (windowId) =>
        success({
          snapshot:
            windowId === 10 ? validSnapshot(1, 3) : validSnapshot(7, 9),
        })
      ),
    });
    const sessionStore = createSessionStore();
    const runtime = createWindowControllerRuntime({ adapter, sessionStore });

    await runtime.bootstrapAllWindows();
    await flushAsync();

    expect(runtime.getControllerState(10)).toEqual(
      expect.objectContaining({ activeTabId: 1, anchorTabId: 3, phase: "ready" })
    );
    expect(runtime.getControllerState(20)).toEqual(
      expect.objectContaining({ activeTabId: 7, anchorTabId: 9, phase: "ready" })
    );
    expect(sessionStore.seedActiveTabHint).toHaveBeenCalledWith(10, 1);
    expect(sessionStore.seedActiveTabHint).toHaveBeenCalledWith(20, 7);
  });

  test("a newer activation during bootstrap prevents a stale seed from overwriting it", async () => {
    const allWindows = createDeferred();
    const adapter = createAdapter({
      readNormalWindowBootstraps: vi.fn(() => allWindows.promise),
      readWindowBootstrap: vi.fn(async () =>
        success({ activeTabId: 2, snapshot: validSnapshot(2, 3) })
      ),
      readWindowSnapshot: vi.fn(async () =>
        success({ snapshot: validSnapshot(2, 3) })
      ),
    });
    const sessionStore = createSessionStore();
    const runtime = createWindowControllerRuntime({ adapter, sessionStore });

    const bootstrapping = runtime.bootstrapAllWindows();
    runtime.handleActivated({ windowId: 10, tabId: 2 });
    allWindows.resolve(success({ windowBootstraps: [bootstrap(10, 1, 3)] }));
    await bootstrapping;
    await flushAsync();

    expect(runtime.getControllerState(10)?.activeTabId).toBe(2);
    expect(sessionStore.writeActiveTabHint).toHaveBeenCalledWith(10, 2);
  });

  test("unknown non-normal windows cannot mutate before live type validation", async () => {
    const oneWindow = createDeferred();
    const adapter = createAdapter({
      readWindowBootstrap: vi.fn(() => oneWindow.promise),
    });
    const runtime = createWindowControllerRuntime({
      adapter,
      sessionStore: createSessionStore(),
    });
    await runtime.bootstrapAllWindows();

    runtime.handleCreated({ id: 91, windowId: 90, index: 0, url: "about:blank" });
    await flushAsync();
    expect(adapter.readWindowSnapshot).not.toHaveBeenCalled();
    expect(adapter.createRightmostAnchor).not.toHaveBeenCalled();
    expect(adapter.activateTab).not.toHaveBeenCalled();
    expect(adapter.moveTabRight).not.toHaveBeenCalled();
    expect(adapter.removeTabs).not.toHaveBeenCalled();

    oneWindow.resolve(
      success({
        activeTabId: 91,
        snapshot: snapshot([tab(91, 0)], "popup"),
      })
    );
    await flushAsync();

    expect(runtime.hasController(90)).toBe(false);
    expect(adapter.createRightmostAnchor).not.toHaveBeenCalled();
    expect(adapter.activateTab).not.toHaveBeenCalled();
  });

  test("window removal is terminal and a late bootstrap result cannot resurrect it", async () => {
    const oneWindow = createDeferred();
    const sessionStore = createSessionStore();
    const adapter = createAdapter({
      readWindowBootstrap: vi.fn(() => oneWindow.promise),
    });
    const runtime = createWindowControllerRuntime({ adapter, sessionStore });
    await runtime.bootstrapAllWindows();

    runtime.handleCreated({ id: 11, windowId: 10, index: 0, url: "about:blank" });
    runtime.handleWindowRemoved(10);
    oneWindow.resolve(success({ activeTabId: 11, snapshot: validSnapshot(11, 13) }));
    await flushAsync();

    expect(runtime.hasController(10)).toBe(false);
    expect(sessionStore.clearWindow).toHaveBeenCalledWith(10);
    expect(adapter.createRightmostAnchor).not.toHaveBeenCalled();
  });

  test("detach and attach route independently to source and destination controllers", async () => {
    const adapter = createAdapter({
      readNormalWindowBootstraps: vi.fn(async () =>
        success({
          windowBootstraps: [bootstrap(10, 1, 3), bootstrap(20, 7, 9)],
        })
      ),
      readWindowSnapshot: vi.fn(async (windowId) =>
        success({
          snapshot:
            windowId === 10 ? validSnapshot(2, 3) : validSnapshot(7, 9),
        })
      ),
    });
    const runtime = createWindowControllerRuntime({
      adapter,
      sessionStore: createSessionStore(),
    });
    await runtime.bootstrapAllWindows();
    await flushAsync();
    adapter.readWindowSnapshot.mockClear();

    runtime.handleDetached(1, { oldWindowId: 10, oldPosition: 0 });
    runtime.handleAttached(1, { newWindowId: 20, newPosition: 0 });
    await flushAsync();

    expect(adapter.readWindowSnapshot).toHaveBeenCalledWith(10);
    expect(adapter.readWindowSnapshot).toHaveBeenCalledWith(20);
    expect(adapter.activateTab).not.toHaveBeenCalled();
  });

  test("cold removal may use a matching session active-id only as a controller recovery hint", async () => {
    const allWindows = createDeferred();
    const adapter = createAdapter({
      readNormalWindowBootstraps: vi.fn(() => allWindows.promise),
      readWindowBootstrap: vi.fn(async () =>
        success({ activeTabId: 2, snapshot: validSnapshot(2, 3) })
      ),
      readWindowSnapshot: vi.fn(async () =>
        success({ snapshot: validSnapshot(2, 3) })
      ),
    });
    const sessionStore = createSessionStore({
      readActiveTabHint: vi.fn(async () => 1),
    });
    const runtime = createWindowControllerRuntime({ adapter, sessionStore });

    const bootstrapping = runtime.bootstrapAllWindows();
    await runtime.handleRemoved(1, { windowId: 10, isWindowClosing: false });
    allWindows.resolve(success({ windowBootstraps: [bootstrap(10, 2, 3)] }));
    await bootstrapping;
    await flushAsync();

    expect(sessionStore.readActiveTabHint).toHaveBeenCalledWith(10);
    expect(adapter.activateTab).toHaveBeenCalledWith(10, 3, expect.any(Function));
  });

  test("one replacement activation after a cold remove does not erase the matching recovery hint", async () => {
    const adapter = createAdapter({
      readWindowBootstrap: vi.fn(async () =>
        success({ activeTabId: 2, snapshot: validSnapshot(2, 3) })
      ),
      readWindowSnapshot: vi.fn(async () =>
        success({ snapshot: validSnapshot(2, 3) })
      ),
    });
    const hint = createDeferred();
    const runtime = createWindowControllerRuntime({
      adapter,
      sessionStore: createSessionStore({ readActiveTabHint: vi.fn(() => hint.promise) }),
    });
    await runtime.bootstrapAllWindows();

    const removal = runtime.handleRemoved(1, { windowId: 10, isWindowClosing: false });
    runtime.handleActivated({ windowId: 10, tabId: 2 });
    hint.resolve(1);
    await removal;
    await flushAsync();

    expect(adapter.activateTab).toHaveBeenCalledWith(10, 3, expect.any(Function));
  });

  test("cold background close and switch-then-close-old never focus from a stale session hint", async () => {
    const backgroundAll = createDeferred();
    const backgroundAdapter = createAdapter({
      readNormalWindowBootstraps: vi.fn(() => backgroundAll.promise),
      readWindowBootstrap: vi.fn(async () =>
        success({ activeTabId: 2, snapshot: validSnapshot(2, 3) })
      ),
      readWindowSnapshot: vi.fn(async () =>
        success({ snapshot: validSnapshot(2, 3) })
      ),
    });
    const backgroundRuntime = createWindowControllerRuntime({
      adapter: backgroundAdapter,
      sessionStore: createSessionStore({
        readActiveTabHint: vi.fn(async () => 2),
      }),
    });
    const backgroundBoot = backgroundRuntime.bootstrapAllWindows();
    await backgroundRuntime.handleRemoved(1, {
      windowId: 10,
      isWindowClosing: false,
    });
    backgroundAll.resolve(success({ windowBootstraps: [bootstrap(10, 2, 3)] }));
    await backgroundBoot;
    await flushAsync();
    expect(backgroundAdapter.activateTab).not.toHaveBeenCalled();
    expect(backgroundRuntime.getControllerState(10)?.activeTabId).toBe(2);

    const switchAll = createDeferred();
    const switchAdapter = createAdapter({
      readNormalWindowBootstraps: vi.fn(() => switchAll.promise),
      readWindowBootstrap: vi.fn(async () =>
        success({ activeTabId: 2, snapshot: validSnapshot(2, 3) })
      ),
      readWindowSnapshot: vi.fn(async () =>
        success({ snapshot: validSnapshot(2, 3) })
      ),
    });
    const switchRuntime = createWindowControllerRuntime({
      adapter: switchAdapter,
      sessionStore: createSessionStore({
        readActiveTabHint: vi.fn(async () => 1),
      }),
    });
    const switchBoot = switchRuntime.bootstrapAllWindows();
    switchRuntime.handleActivated({ windowId: 10, tabId: 2 });
    await switchRuntime.handleRemoved(1, {
      windowId: 10,
      isWindowClosing: false,
    });
    switchAll.resolve(success({ windowBootstraps: [bootstrap(10, 2, 3)] }));
    await switchBoot;
    await flushAsync();

    expect(switchAdapter.activateTab).not.toHaveBeenCalled();
    expect(switchRuntime.getControllerState(10)?.activeTabId).toBe(2);
  });

  test("cold activation in a popup never writes a session hint before or after validation", async () => {
    const oneWindow = createDeferred();
    const adapter = createAdapter({
      readWindowBootstrap: vi.fn(() => oneWindow.promise),
    });
    const sessionStore = createSessionStore();
    const runtime = createWindowControllerRuntime({ adapter, sessionStore });

    runtime.handleActivated({ windowId: 90, tabId: 91 });
    expect(sessionStore.writeActiveTabHint).not.toHaveBeenCalled();

    oneWindow.resolve(
      success({
        activeTabId: 91,
        snapshot: snapshot([tab(91, 0)], "popup"),
      })
    );
    await flushAsync();

    expect(runtime.hasController(90)).toBe(false);
    expect(sessionStore.writeActiveTabHint).not.toHaveBeenCalled();
    expect(adapter.createRightmostAnchor).not.toHaveBeenCalled();
    expect(adapter.activateTab).not.toHaveBeenCalled();
  });

  test("cold activation whose bootstrap returns window-gone never writes a session hint", async () => {
    const adapter = createAdapter({
      readWindowBootstrap: vi.fn(async () => ({
        kind: MutationOutcomeKind.WINDOW_GONE,
      })),
    });
    const sessionStore = createSessionStore();
    const runtime = createWindowControllerRuntime({ adapter, sessionStore });

    runtime.handleActivated({ windowId: 92, tabId: 93 });
    await flushAsync();

    expect(runtime.hasController(92)).toBe(false);
    expect(sessionStore.writeActiveTabHint).not.toHaveBeenCalled();
  });

  test("multiple cold activations before validation write only the latest active hint once verified", async () => {
    const oneWindow = createDeferred();
    const adapter = createAdapter({
      readWindowBootstrap: vi.fn(() => oneWindow.promise),
      readWindowSnapshot: vi.fn(async () => success({ snapshot: validSnapshot(4, 3) })),
    });
    const sessionStore = createSessionStore();
    const runtime = createWindowControllerRuntime({ adapter, sessionStore });

    runtime.handleActivated({ windowId: 10, tabId: 2 });
    runtime.handleActivated({ windowId: 10, tabId: 4 });
    expect(sessionStore.writeActiveTabHint).not.toHaveBeenCalled();

    oneWindow.resolve(
      success({
        activeTabId: 1,
        snapshot: validSnapshot(1, 3),
      })
    );
    await flushAsync();

    expect(runtime.getControllerState(10)?.activeTabId).toBe(4);
    expect(sessionStore.writeActiveTabHint.mock.calls).toEqual([[10, 4]]);
  });

  test("confirmed non-normal popup window IDs are cached to avoid repeated bootstrap reads", async () => {
    const adapter = createAdapter({
      readWindowBootstrap: vi.fn(async () =>
        success({
          activeTabId: 91,
          snapshot: snapshot([tab(91, 0)], "popup"),
        })
      ),
    });
    const sessionStore = createSessionStore();
    const runtime = createWindowControllerRuntime({ adapter, sessionStore });

    runtime.handleCreated({ id: 91, windowId: 90, index: 0, url: "about:blank" });
    await flushAsync();
    expect(adapter.readWindowBootstrap).toHaveBeenCalledTimes(1);

    runtime.handleUpdated(91, { url: "https://example.com/" }, { id: 91, windowId: 90, url: "https://example.com/" });
    runtime.handleActivated({ windowId: 90, tabId: 91 });
    runtime.handleMoved(91, { windowId: 90, fromIndex: 0, toIndex: 0 });
    await runtime.handleRemoved(91, { windowId: 90, isWindowClosing: false });
    await flushAsync();

    expect(adapter.readWindowBootstrap).toHaveBeenCalledTimes(1);
    expect(runtime.hasController(90)).toBe(false);
    expect(sessionStore.writeActiveTabHint).not.toHaveBeenCalled();
    expect(adapter.createRightmostAnchor).not.toHaveBeenCalled();
    expect(adapter.activateTab).not.toHaveBeenCalled();
    expect(adapter.moveTabRight).not.toHaveBeenCalled();
    expect(adapter.removeTabs).not.toHaveBeenCalled();
  });

  test("handleWindowCreated caches non-normal popup IDs and discards any unverified provisional record", async () => {
    const oneWindow = createDeferred();
    const adapter = createAdapter({
      readWindowBootstrap: vi.fn(() => oneWindow.promise),
    });
    const sessionStore = createSessionStore();
    const runtime = createWindowControllerRuntime({ adapter, sessionStore });

    runtime.handleCreated({ id: 96, windowId: 95, index: 0, url: "about:blank" });
    runtime.handleWindowCreated({ id: 95, type: "popup" });
    oneWindow.resolve(
      success({
        activeTabId: 96,
        snapshot: validSnapshot(96, 97),
      })
    );
    await flushAsync();

    runtime.handleActivated({ windowId: 95, tabId: 96 });
    await flushAsync();

    expect(adapter.readWindowBootstrap).toHaveBeenCalledTimes(1);
    expect(runtime.hasController(95)).toBe(false);
    expect(sessionStore.writeActiveTabHint).not.toHaveBeenCalled();
  });

  test("malformed bootstrap with undefined windowType is not cached as non-normal", async () => {
    const adapter = createAdapter({
      readWindowBootstrap: vi
        .fn()
        .mockResolvedValueOnce(
          success({
            activeTabId: 1,
            snapshot: { windowType: undefined, tabs: [tab(1, 0), tab(3, 1, true)] },
          })
        )
        .mockResolvedValueOnce(
          success({
            activeTabId: 1,
            snapshot: validSnapshot(1, 3),
          })
        ),
      readWindowSnapshot: vi.fn(async () => success({ snapshot: validSnapshot(1, 3) })),
    });
    const runtime = createWindowControllerRuntime({
      adapter,
      sessionStore: createSessionStore(),
    });

    runtime.handleCreated({ id: 1, windowId: 10, index: 0, url: "about:blank" });
    await flushAsync();
    expect(runtime.hasController(10)).toBe(false);

    runtime.handleActivated({ windowId: 10, tabId: 1 });
    await flushAsync();
    expect(adapter.readWindowBootstrap).toHaveBeenCalledTimes(2);
    expect(runtime.hasController(10)).toBe(true);
  });
});
