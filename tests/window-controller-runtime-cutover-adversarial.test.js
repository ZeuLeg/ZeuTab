import { describe, expect, test, vi } from "vitest";
import { createWindowControllerRuntime } from "../dist/src/window-controller-runtime.js";
import { MutationOutcomeKind } from "../dist/src/tab-mutation-policy.js";
import { createDeferred } from "./support/deterministic-operations.js";

const success = (details = {}) => ({
  kind: MutationOutcomeKind.SUCCESS,
  ...details,
});
const tab = (id, index, isAnchor = false) => ({ id, index, isAnchor });
const snapshot = (tabs) => ({ windowType: "normal", tabs });
const bootstrap = (windowId, activeTabId = 1, anchorTabId = 3) => ({
  windowId,
  activeTabId,
  snapshot: snapshot([
    tab(activeTabId, 0),
    tab(anchorTabId, 1, true),
  ]),
});

function createAdapter(overrides = {}) {
  return {
    readNormalWindowBootstraps: vi.fn(async () =>
      success({ windowBootstraps: [] })
    ),
    readWindowBootstrap: vi.fn(async () => ({
      kind: MutationOutcomeKind.WINDOW_GONE,
    })),
    readWindowSnapshot: vi.fn(async () =>
      success({ snapshot: snapshot([tab(1, 0), tab(3, 1, true)]) })
    ),
    createRightmostAnchor: vi.fn(async () => success({ tabId: 3 })),
    activateTab: vi.fn(async () => success()),
    moveTabRight: vi.fn(async () => success()),
    removeTabs: vi.fn(async () => success()),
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

async function flushAsync(turns = 20) {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
}

describe("WindowController runtime cutover adversarial bootstrap", () => {
  test("malformed successful global bootstrap remains retryable instead of permanently completing", async () => {
    const adapter = createAdapter({
      readNormalWindowBootstraps: vi
        .fn()
        .mockResolvedValueOnce(success({ windowBootstraps: null }))
        .mockResolvedValueOnce(
          success({ windowBootstraps: [bootstrap(10, 1, 3)] })
        ),
    });
    const runtime = createWindowControllerRuntime({
      adapter,
      sessionStore: createSessionStore(),
      logger: { warn: vi.fn() },
    });

    await runtime.bootstrapAllWindows();
    expect(runtime.hasController(10)).toBe(false);

    await runtime.bootstrapAllWindows();
    await flushAsync();

    expect(adapter.readNormalWindowBootstraps).toHaveBeenCalledTimes(2);
    expect(runtime.hasController(10)).toBe(true);
  });

  test("a malformed entry cannot make a partially applied global bootstrap terminal", async () => {
    const adapter = createAdapter({
      readNormalWindowBootstraps: vi
        .fn()
        .mockResolvedValueOnce(
          success({
            windowBootstraps: [
              bootstrap(10, 1, 3),
              { windowId: 20, activeTabId: null, snapshot: snapshot([tab(9, 0)]) },
            ],
          })
        )
        .mockResolvedValueOnce(
          success({ windowBootstraps: [bootstrap(10, 1, 3), bootstrap(20, 7, 9)] })
        ),
    });
    const runtime = createWindowControllerRuntime({
      adapter,
      sessionStore: createSessionStore(),
      logger: { warn: vi.fn() },
    });

    await runtime.bootstrapAllWindows();
    await flushAsync();
    expect(runtime.hasController(10)).toBe(true);
    expect(runtime.hasController(20)).toBe(false);

    await runtime.bootstrapAllWindows();
    await flushAsync();

    expect(adapter.readNormalWindowBootstraps).toHaveBeenCalledTimes(2);
    expect(runtime.hasController(20)).toBe(true);
  });

  test("fatal global bootstrap remains retryable", async () => {
    const adapter = createAdapter({
      readNormalWindowBootstraps: vi
        .fn()
        .mockResolvedValueOnce({ kind: MutationOutcomeKind.FATAL })
        .mockResolvedValueOnce(success({ windowBootstraps: [bootstrap(10)] })),
    });
    const runtime = createWindowControllerRuntime({
      adapter,
      sessionStore: createSessionStore(),
      logger: { warn: vi.fn() },
    });

    await runtime.bootstrapAllWindows();
    await runtime.bootstrapAllWindows();
    await flushAsync();

    expect(adapter.readNormalWindowBootstraps).toHaveBeenCalledTimes(2);
    expect(runtime.hasController(10)).toBe(true);
  });

  test("a late global bootstrap cannot resurrect a window removed while the bulk read is pending", async () => {
    const bulkRead = createDeferred();
    const adapter = createAdapter({
      readNormalWindowBootstraps: vi.fn(() => bulkRead.promise),
    });
    const sessionStore = createSessionStore();
    const runtime = createWindowControllerRuntime({ adapter, sessionStore });

    const bootstrapping = runtime.bootstrapAllWindows();
    runtime.handleWindowRemoved(10);
    bulkRead.resolve(success({ windowBootstraps: [bootstrap(10)] }));
    await bootstrapping;
    await flushAsync();

    expect(runtime.hasController(10)).toBe(false);
    expect(sessionStore.seedActiveTabHint).not.toHaveBeenCalledWith(10, 1);
    expect(adapter.createRightmostAnchor).not.toHaveBeenCalled();
    expect(adapter.moveTabRight).not.toHaveBeenCalled();
    expect(adapter.removeTabs).not.toHaveBeenCalled();
  });

  test("late activation after window removal cannot recreate state or rewrite its cleared session hint", async () => {
    const adapter = createAdapter();
    const sessionStore = createSessionStore();
    const runtime = createWindowControllerRuntime({ adapter, sessionStore });

    runtime.handleWindowRemoved(10);
    runtime.handleActivated({ windowId: 10, tabId: 2 });
    await flushAsync();

    expect(runtime.hasController(10)).toBe(false);
    expect(adapter.readWindowBootstrap).not.toHaveBeenCalled();
    expect(sessionStore.clearWindow).toHaveBeenCalledWith(10);
    expect(sessionStore.writeActiveTabHint).not.toHaveBeenCalled();
  });

  test("global bootstrap failures do not expose raw error details in diagnostic logs", async () => {
    const logger = { warn: vi.fn() };
    const adapter = createAdapter({
      readNormalWindowBootstraps: vi.fn().mockRejectedValue({
        url: "https://example.invalid/private",
      }),
    });
    const runtime = createWindowControllerRuntime({
      adapter,
      sessionStore: createSessionStore(),
      logger,
    });
    await runtime.bootstrapAllWindows();
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
      "ZeuTab global bootstrap failed:",
      "operation rejected"
    );
  });

  test("session read rejection cannot authorize cold focus", async () => {
    const adapter = createAdapter({
      readWindowBootstrap: vi.fn(async () =>
        success({ activeTabId: 2, snapshot: snapshot([tab(2, 0), tab(3, 1, true)]) })
      ),
    });
    const logger = { warn: vi.fn() };
    const runtime = createWindowControllerRuntime({
      adapter,
      sessionStore: createSessionStore({
        readActiveTabHint: vi.fn(async () => {
          throw new Error("session read rejected: https://example.invalid/private");
        }),
      }),
      logger,
    });
    await runtime.bootstrapAllWindows();

    await runtime.handleRemoved(1, { windowId: 10, isWindowClosing: false });
    await flushAsync();

    expect(adapter.activateTab).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      "ZeuTab session recovery read failed:",
      "operation rejected"
    );
  });

  test("session activation write rejection does not block live controller routing", async () => {
    const adapter = createAdapter({
      readWindowBootstrap: vi.fn(async () =>
        success({ activeTabId: 2, snapshot: snapshot([tab(2, 0), tab(3, 1, true)]) })
      ),
    });
    const logger = { warn: vi.fn() };
    const runtime = createWindowControllerRuntime({
      adapter,
      sessionStore: createSessionStore({
        writeActiveTabHint: vi.fn(async () => {
          throw new Error("session write rejected: https://example.invalid/private");
        }),
      }),
      logger,
    });
    await runtime.bootstrapAllWindows();

    runtime.handleActivated({ windowId: 10, tabId: 2 });
    await flushAsync();

    expect(runtime.getControllerState(10)?.activeTabId).toBe(2);
    expect(logger.warn).toHaveBeenCalledWith(
      "ZeuTab session activation write failed:",
      "operation rejected"
    );
  });
});
