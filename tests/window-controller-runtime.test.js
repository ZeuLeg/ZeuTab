import { createWindowControllerRuntime } from "../src/window-controller-runtime.js";
import { MutationOutcomeKind } from "../src/tab-mutation-policy.js";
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
    readNormalWindowBootstraps: jest.fn(async () => success({ windowBootstraps: [] })),
    readWindowBootstrap: jest.fn(async (windowId) =>
      success({
        activeTabId: 1,
        snapshot: validSnapshot(1, windowId + 100),
      })
    ),
    readWindowSnapshot: jest.fn(async (windowId) =>
      success({ snapshot: validSnapshot(1, windowId + 100) })
    ),
    createRightmostAnchor: jest.fn(async () => success({ tabId: 99 })),
    activateTab: jest.fn(async () => success()),
    moveTabRight: jest.fn(async () => success()),
    removeTabs: jest.fn(async () => success()),
    removeOrphanedAnchor: jest.fn(async () => success({ removed: false })),
    readTabAnchorStatus: jest.fn(async () => success({ isAnchor: false, windowId: 20 })),
    ...overrides,
  };
}

function createSessionStore(overrides = {}) {
  return {
    readActiveTabHint: jest.fn(async () => null),
    seedActiveTabHint: jest.fn(async () => undefined),
    writeActiveTabHint: jest.fn(async () => undefined),
    clearWindow: jest.fn(async () => undefined),
    ...overrides,
  };
}

async function flushAsync(turns = 30) {
  for (let index = 0; index < turns; index += 1) {
    await Promise.resolve();
  }
}

describe("WindowController production runtime", () => {

  test("detach of the last content tab asks the adapter to clean the source window", async () => {
    const adapter = createAdapter({
      readNormalWindowBootstraps: jest.fn(async () =>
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
      readNormalWindowBootstraps: jest.fn(async () =>
        success({ windowBootstraps: [bootstrap(10, 1, 3)] })
      ),
      readWindowSnapshot: jest.fn(async () =>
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
      readWindowBootstrap: jest.fn(() => pending.promise),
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
      readWindowBootstrap: jest.fn((windowId) =>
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
      readTabAnchorStatus: jest.fn(async () => success({ isAnchor: true, windowId: 20 })),
      readNormalWindowBootstraps: jest.fn(async () =>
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
      readNormalWindowBootstraps: jest.fn(async () =>
        success({ windowBootstraps: [bootstrap(10, 1, 3), bootstrap(20, 7, 9)] })
      ),
      removeOrphanedAnchor: jest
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
      readNormalWindowBootstraps: jest.fn(async () =>
        success({ windowBootstraps: [bootstrap(10, 1, 3), bootstrap(20, 7, 9)] })
      ),
      removeOrphanedAnchor: jest.fn(async () => success({ removed: false })),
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
      readNormalWindowBootstraps: jest.fn(async () =>
        success({
          windowBootstraps: [bootstrap(10, 1, 3), bootstrap(20, 7, 9)],
        })
      ),
      readWindowSnapshot: jest.fn(async (windowId) =>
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
      readNormalWindowBootstraps: jest.fn(() => allWindows.promise),
      readWindowBootstrap: jest.fn(async () =>
        success({ activeTabId: 2, snapshot: validSnapshot(2, 3) })
      ),
      readWindowSnapshot: jest.fn(async () =>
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
      readWindowBootstrap: jest.fn(() => oneWindow.promise),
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
      readWindowBootstrap: jest.fn(() => oneWindow.promise),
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
      readNormalWindowBootstraps: jest.fn(async () =>
        success({
          windowBootstraps: [bootstrap(10, 1, 3), bootstrap(20, 7, 9)],
        })
      ),
      readWindowSnapshot: jest.fn(async (windowId) =>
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
      readNormalWindowBootstraps: jest.fn(() => allWindows.promise),
      readWindowBootstrap: jest.fn(async () =>
        success({ activeTabId: 2, snapshot: validSnapshot(2, 3) })
      ),
      readWindowSnapshot: jest.fn(async () =>
        success({ snapshot: validSnapshot(2, 3) })
      ),
    });
    const sessionStore = createSessionStore({
      readActiveTabHint: jest.fn(async () => 1),
    });
    const runtime = createWindowControllerRuntime({ adapter, sessionStore });

    const bootstrapping = runtime.bootstrapAllWindows();
    await runtime.handleRemoved(1, { windowId: 10, isWindowClosing: false });
    allWindows.resolve(success({ windowBootstraps: [bootstrap(10, 2, 3)] }));
    await bootstrapping;
    await flushAsync();

    expect(sessionStore.readActiveTabHint).toHaveBeenCalledWith(10);
    expect(adapter.activateTab).toHaveBeenCalledWith(10, 3);
  });

  test("one replacement activation after a cold remove does not erase the matching recovery hint", async () => {
    const adapter = createAdapter({
      readWindowBootstrap: jest.fn(async () =>
        success({ activeTabId: 2, snapshot: validSnapshot(2, 3) })
      ),
      readWindowSnapshot: jest.fn(async () =>
        success({ snapshot: validSnapshot(2, 3) })
      ),
    });
    const hint = createDeferred();
    const runtime = createWindowControllerRuntime({
      adapter,
      sessionStore: createSessionStore({ readActiveTabHint: jest.fn(() => hint.promise) }),
    });
    await runtime.bootstrapAllWindows();

    const removal = runtime.handleRemoved(1, { windowId: 10, isWindowClosing: false });
    runtime.handleActivated({ windowId: 10, tabId: 2 });
    hint.resolve(1);
    await removal;
    await flushAsync();

    expect(adapter.activateTab).toHaveBeenCalledWith(10, 3);
  });

  test("cold background close and switch-then-close-old never focus from a stale session hint", async () => {
    const backgroundAll = createDeferred();
    const backgroundAdapter = createAdapter({
      readNormalWindowBootstraps: jest.fn(() => backgroundAll.promise),
      readWindowBootstrap: jest.fn(async () =>
        success({ activeTabId: 2, snapshot: validSnapshot(2, 3) })
      ),
      readWindowSnapshot: jest.fn(async () =>
        success({ snapshot: validSnapshot(2, 3) })
      ),
    });
    const backgroundRuntime = createWindowControllerRuntime({
      adapter: backgroundAdapter,
      sessionStore: createSessionStore({
        readActiveTabHint: jest.fn(async () => 2),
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
      readNormalWindowBootstraps: jest.fn(() => switchAll.promise),
      readWindowBootstrap: jest.fn(async () =>
        success({ activeTabId: 2, snapshot: validSnapshot(2, 3) })
      ),
      readWindowSnapshot: jest.fn(async () =>
        success({ snapshot: validSnapshot(2, 3) })
      ),
    });
    const switchRuntime = createWindowControllerRuntime({
      adapter: switchAdapter,
      sessionStore: createSessionStore({
        readActiveTabHint: jest.fn(async () => 1),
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
});
