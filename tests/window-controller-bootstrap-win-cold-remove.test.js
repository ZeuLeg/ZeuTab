import { describe, expect, test, vi } from "vitest";
import { createWindowControllerRuntime } from "../dist/src/window-controller-runtime.js";
import { MutationOutcomeKind } from "../dist/src/tab-mutation-policy.js";

const success = (details = {}) => ({
  kind: MutationOutcomeKind.SUCCESS,
  ...details,
});
const tab = (id, index, isAnchor = false) => ({ id, index, isAnchor });
const snapshot = (tabs) => ({ windowType: "normal", tabs });

async function flushAsync(turns = 30) {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
}

describe("cold removal when bootstrap wins the worker-start race", () => {
  test("matching pre-wake session hint still reaches controller recovery", async () => {
    const adapter = {
      readNormalWindowBootstraps: vi.fn(async () =>
        success({
          windowBootstraps: [
            {
              windowId: 10,
              activeTabId: 2,
              snapshot: snapshot([tab(2, 0), tab(3, 1, true)]),
            },
          ],
        })
      ),
      readWindowBootstrap: vi.fn(),
      readWindowSnapshot: vi.fn(async () =>
        success({ snapshot: snapshot([tab(2, 0), tab(3, 1, true)]) })
      ),
      createRightmostAnchor: vi.fn(async () => success({ tabId: 3 })),
      activateTab: vi.fn(async () => success()),
      moveTabRight: vi.fn(async () => success()),
      removeTabs: vi.fn(async () => success()),
    };
    const sessionStore = {
      readActiveTabHint: vi.fn(async () => 1),
      seedActiveTabHint: vi.fn(async () => undefined),
      writeActiveTabHint: vi.fn(async () => undefined),
      clearWindow: vi.fn(async () => undefined),
    };
    const runtime = createWindowControllerRuntime({ adapter, sessionStore });

    // Simulate top-level bootstrap completing from post-removal live state before
    // Chrome delivers the wake-triggering onRemoved callback to this worker.
    await runtime.bootstrapAllWindows();
    await flushAsync();
    expect(runtime.getControllerState(10)?.activeTabId).toBe(2);

    await runtime.handleRemoved(1, {
      windowId: 10,
      isWindowClosing: false,
    });
    await flushAsync();

    expect(sessionStore.readActiveTabHint).toHaveBeenCalledWith(10);
    expect(adapter.activateTab).toHaveBeenCalledWith(10, 3, expect.any(Function));
  });
});
