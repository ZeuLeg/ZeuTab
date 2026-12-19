import { describe, expect, test, vi } from "vitest";
import {
  createChromeAdapter,
  normalizeWindowBootstrap,
} from "../dist/src/chrome-adapter.js";
import { MutationOutcomeKind } from "../dist/src/tab-mutation-policy.js";

function tab(id, index, { active = false, url = "about:blank" } = {}, windowId = 10) {
  return { id, index, windowId, active, url };
}

function liveWindow(tabs, extras = {}) {
  return { id: 10, type: "normal", tabs, ...extras };
}

function chromeFor(window) {
  return {
    windows: {
      get: vi.fn(async () => window),
      getAll: vi.fn(async () => [window]),
    },
    tabs: {
      get: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      move: vi.fn(),
      remove: vi.fn(),
    },
  };
}

describe("Chrome adapter bootstrap observations", () => {
  test("keeps structural snapshot pure while returning separately validated active identity", () => {
    const normalized = normalizeWindowBootstrap(
      liveWindow([
        tab(1, 0),
        tab(3, 1, { active: true, url: "chrome://newtab/" }),
      ]),
      10
    );

    expect(normalized).toEqual({
      activeTabId: 3,
      snapshot: {
        windowType: "normal",
        tabs: [
          { id: 1, index: 0, isAnchor: false },
          { id: 3, index: 1, isAnchor: true },
        ],
      },
    });
    expect(normalized.snapshot).not.toHaveProperty("activeTabId");
  });

  test.each([
    ["no active tab", [tab(1, 0), tab(2, 1)]],
    ["multiple active tabs", [tab(1, 0, { active: true }), tab(2, 1, { active: true })]],
  ])("rejects malformed bootstrap state with %s", (_name, tabs) => {
    expect(() => normalizeWindowBootstrap(liveWindow(tabs), 10)).toThrow(
      "unique active tab"
    );
  });

  test("reads one populated window once for active identity and structure", async () => {
    const window = liveWindow([
      tab(1, 0, { active: true }),
      tab(3, 1, { url: "chrome://newtab/" }),
    ]);
    const chromeApi = chromeFor(window);
    const adapter = createChromeAdapter({ chromeApi });

    await expect(adapter.readWindowBootstrap(10)).resolves.toEqual({
      kind: MutationOutcomeKind.SUCCESS,
      activeTabId: 1,
      snapshot: {
        windowType: "normal",
        tabs: [
          { id: 1, index: 0, isAnchor: false },
          { id: 3, index: 1, isAnchor: true },
        ],
      },
    });
    expect(chromeApi.windows.get).toHaveBeenCalledTimes(1);
    expect(chromeApi.windows.get).toHaveBeenCalledWith(10, { populate: true });
  });

  test("bulk bootstrap preserves window identity and validates each active tab", async () => {
    const first = liveWindow([
      tab(1, 0, { active: true }),
      tab(3, 1, { url: "chrome://newtab/" }),
    ]);
    const second = {
      id: 20,
      type: "normal",
      tabs: [
        tab(7, 0, { active: true }, 20),
        tab(9, 1, { url: "chrome://newtab/" }, 20),
      ],
    };
    const chromeApi = chromeFor(first);
    chromeApi.windows.getAll.mockResolvedValue([second, first]);
    const adapter = createChromeAdapter({ chromeApi });

    const result = await adapter.readNormalWindowBootstraps();

    expect(result.kind).toBe(MutationOutcomeKind.SUCCESS);
    expect(result.windowBootstraps.map(({ windowId, activeTabId }) => ({
      windowId,
      activeTabId,
    }))).toEqual([
      { windowId: 20, activeTabId: 7 },
      { windowId: 10, activeTabId: 1 },
    ]);
    expect(chromeApi.windows.getAll).toHaveBeenCalledWith({
      populate: true,
      windowTypes: ["normal"],
    });
  });

  test("fails closed on malformed populated bootstrap state", async () => {
    const chromeApi = chromeFor(liveWindow([tab(1, 0)]));
    const adapter = createChromeAdapter({ chromeApi });

    await expect(adapter.readWindowBootstrap(10)).resolves.toEqual({
      kind: MutationOutcomeKind.FATAL,
      reason: "bootstrap-read-failed",
    });
  });
});
