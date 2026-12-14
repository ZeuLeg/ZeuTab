import { createWindowControllerRuntime } from "../src/window-controller-runtime.js";
import { MutationOutcomeKind } from "../src/tab-mutation-policy.js";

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
      readNormalWindowBootstraps: jest.fn(async () =>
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
      readWindowBootstrap: jest.fn(),
      readWindowSnapshot: jest.fn(async () =>
        success({ snapshot: snapshot([tab(2, 0), tab(3, 1, true)]) })
      ),
      createRightmostAnchor: jest.fn(async () => success({ tabId: 3 })),
      activateTab: jest.fn(async () => success()),
      moveTabRight: jest.fn(async () => success()),
      removeTabs: jest.fn(async () => success()),
    };
    const sessionStore = {
      readActiveTabHint: jest.fn(async () => 1),
      seedActiveTabHint: jest.fn(async () => undefined),
      writeActiveTabHint: jest.fn(async () => undefined),
      clearWindow: jest.fn(async () => undefined),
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
    expect(adapter.activateTab).toHaveBeenCalledWith(10, 3);
  });
});
