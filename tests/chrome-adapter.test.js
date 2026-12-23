import { describe, expect, test, vi } from "vitest";
import {
  createChromeAdapter,
  normalizeWindowSnapshot,
} from "../dist/src/chrome-adapter.js";
import { planReconciliation, ReconcilePlanKind } from "../dist/src/reconcile-plan.js";
import { MutationOutcomeKind } from "../dist/src/tab-mutation-policy.js";
import {
  createCallRecorder,
  createDeferred,
} from "./support/deterministic-operations.js";

// Explicitly provide positive evidence for the legacy disposable-anchor fixtures.
const freshProvenance = {
  classify: () => ({ removable: true, preferred: false }),
  isFresh: () => true,
  ownedCreated: () => {},
};
const transientError = () =>
  new Error("Tabs cannot be edited right now (user may be dragging a tab).");

function tab(id, index, extras = {}, windowId = 10) {
  return {
    id,
    index,
    windowId,
    url: "https://example.com/",
    ...extras,
  };
}

function liveWindow(tabs = [], extras = {}) {
  return {
    id: 10,
    type: "normal",
    tabs,
    ...extras,
  };
}

function setupChrome({ tabs = [tab(1, 0)], window = liveWindow(tabs) } = {}) {
  return {
    windows: {
      get: vi.fn().mockResolvedValue(window),
      getAll: vi.fn().mockResolvedValue([window]),
    },
    tabs: {
      get: vi.fn(async (tabId) => ({ id: tabId, windowId: 10, url: "chrome://newtab/", pinned: false, groupId: -1 })),
      create: vi.fn().mockResolvedValue({ id: 99, windowId: 10 }),
      update: vi.fn(async (tabId) => ({ id: tabId, windowId: 10 })),
      move: vi.fn(async (tabId) => ({ id: tabId, windowId: 10 })),
      remove: vi.fn().mockResolvedValue(undefined),
    },
  };
}

describe("normalizeWindowSnapshot", () => {
  test("sorts by live tab index and reuses the existing anchor predicate", () => {
    const normalized = normalizeWindowSnapshot(
      liveWindow([
        tab(30, 2, { url: "chrome://newtab/" }),
        tab(10, 0, {
          url: "chrome://newtab/",
          pendingUrl: "https://example.com/leaving",
        }),
        tab(20, 1, { url: "chrome://new-tab-page/" }),
      ])
    );

    expect(normalized).toEqual({
      windowType: "normal",
      tabs: [
        { id: 10, index: 0, isAnchor: false },
        { id: 20, index: 1, isAnchor: true },
        { id: 30, index: 2, isAnchor: true },
      ],
    });
  });

  test("produces planner input that is independent of Chrome array ordering", () => {
    const normalized = normalizeWindowSnapshot(
      liveWindow([
        tab(3, 2),
        tab(1, 0, { url: "chrome://newtab/" }),
        tab(2, 1, { url: "chrome://newtab/" }),
      ]), undefined, freshProvenance.classify
    );

    expect(planReconciliation(normalized)).toEqual({
      kind: ReconcilePlanKind.REMOVE_DUPLICATES_THEN_MOVE,
      survivorTabId: 2,
      duplicateTabIds: [1],
    });
  });

  test("rejects malformed live snapshots before they reach the planner", () => {
    expect(() =>
      normalizeWindowSnapshot(
        liveWindow([
          tab(1, 0),
          tab(2, 2),
        ])
      )
    ).toThrow("non-contiguous tab indexes");
  });
});

describe("Chrome adapter snapshot reads", () => {
  test("reads and normalizes one populated live window", async () => {
    const chromeApi = setupChrome({
      tabs: [
        tab(2, 1, { url: "chrome://newtab/" }),
        tab(1, 0),
      ],
    });
    const adapter = createChromeAdapter({ chromeApi });

    await expect(adapter.readWindowSnapshot(10)).resolves.toEqual({
      kind: MutationOutcomeKind.SUCCESS,
      snapshot: {
        windowType: "normal",
        tabs: [
          { id: 1, index: 0, isAnchor: false },
          { id: 2, index: 1, isAnchor: true },
        ],
      },
    });
    expect(chromeApi.windows.get).toHaveBeenCalledWith(10, { populate: true });
  });

  test("preserves each window identity outside bootstrap planner snapshots", async () => {
    const first = liveWindow([tab(1, 0)]);
    const second = {
      id: 20,
      type: "normal",
      tabs: [tab(7, 0, { url: "chrome://newtab/" }, 20)],
    };
    const chromeApi = setupChrome({ window: first });
    chromeApi.windows.getAll.mockResolvedValue([second, first]);
    const adapter = createChromeAdapter({ chromeApi });

    const result = await adapter.readNormalWindowSnapshots();

    expect(result).toEqual({
      kind: MutationOutcomeKind.SUCCESS,
      windowSnapshots: [
        {
          windowId: 20,
          snapshot: {
            windowType: "normal",
            tabs: [{ id: 7, index: 0, isAnchor: true }],
          },
        },
        {
          windowId: 10,
          snapshot: {
            windowType: "normal",
            tabs: [{ id: 1, index: 0, isAnchor: false }],
          },
        },
      ],
    });
    expect(chromeApi.windows.getAll).toHaveBeenCalledWith({
      populate: true,
      windowTypes: ["normal"],
    });
  });

  test("fails closed when a bootstrap window has no usable identity", async () => {
    const chromeApi = setupChrome();
    chromeApi.windows.getAll.mockResolvedValue([
      {
        type: "normal",
        tabs: [],
      },
    ]);
    const adapter = createChromeAdapter({ chromeApi });

    await expect(adapter.readNormalWindowSnapshots()).resolves.toEqual({
      kind: MutationOutcomeKind.FATAL,
      reason: "snapshot-read-failed",
    });
  });

  test("maps a missing requested window to window-gone", async () => {
    const chromeApi = setupChrome();
    chromeApi.windows.get.mockRejectedValue(new Error("No window with id: 10."));
    const adapter = createChromeAdapter({ chromeApi });

    await expect(adapter.readWindowSnapshot(10)).resolves.toEqual({
      kind: MutationOutcomeKind.WINDOW_GONE,
    });
  });

  test("fails closed when Chrome returns a malformed snapshot", async () => {
    const chromeApi = setupChrome();
    chromeApi.windows.get.mockResolvedValue(
      liveWindow([tab(1, 0, {}, 20)])
    );
    const adapter = createChromeAdapter({ chromeApi });

    await expect(adapter.readWindowSnapshot(10)).resolves.toEqual({
      kind: MutationOutcomeKind.FATAL,
      reason: "snapshot-read-failed",
    });
  });
});

describe("Chrome adapter mutations", () => {
  test("creates an explicit New Tab at the live rightmost index", async () => {
    const chromeApi = setupChrome({ tabs: [tab(1, 0), tab(2, 1)] });
    const adapter = createChromeAdapter({ chromeApi });

    await expect(adapter.createRightmostAnchor(10)).resolves.toEqual({
      kind: MutationOutcomeKind.SUCCESS,
      attempts: 1,
      tabId: 99,
    });
    expect(chromeApi.tabs.create).toHaveBeenCalledWith({
      windowId: 10,
      index: 2,
      url: "chrome://newtab/",
      active: false,
    });
  });

  test("does not report a created anchor in another window as success", async () => {
    const chromeApi = setupChrome();
    chromeApi.tabs.create.mockResolvedValue({ id: 99, windowId: 20 });
    const adapter = createChromeAdapter({ chromeApi });

    await expect(adapter.createRightmostAnchor(10)).resolves.toEqual({
      kind: MutationOutcomeKind.TAB_GONE,
      attempts: 1,
      reason: "tab-not-in-window",
    });
  });

  test("re-reads live state before a create retry instead of freezing an old index", async () => {
    const chromeApi = setupChrome({ tabs: [tab(1, 0)] });
    chromeApi.windows.get
      .mockResolvedValueOnce(liveWindow([tab(1, 0)]))
      .mockResolvedValueOnce(liveWindow([tab(1, 0), tab(2, 1)]));
    chromeApi.tabs.create
      .mockRejectedValueOnce(transientError())
      .mockResolvedValueOnce({ id: 99, windowId: 10 });
    const sleeper = createCallRecorder(() => Promise.resolve());
    const adapter = createChromeAdapter({
      chromeApi,
      sleep: (ms) => sleeper.call(ms),
    });

    await expect(adapter.createRightmostAnchor(10)).resolves.toEqual({
      kind: MutationOutcomeKind.SUCCESS,
      attempts: 2,
      tabId: 99,
    });
    expect(
      chromeApi.tabs.create.mock.calls.map(([properties]) => properties.index)
    ).toEqual([1, 2]);
    expect(sleeper.calls).toHaveLength(1);
  });

  test("activates a known tab directly and validates the returned identity", async () => {
    const chromeApi = setupChrome();
    const adapter = createChromeAdapter({ chromeApi });

    await expect(adapter.activateTab(10, 7)).resolves.toEqual({
      kind: MutationOutcomeKind.SUCCESS,
      attempts: 1,
    });
    expect(chromeApi.tabs.update).toHaveBeenCalledWith(7, { active: true });
    expect(chromeApi.tabs.get).not.toHaveBeenCalled();
    expect(chromeApi.windows.get).not.toHaveBeenCalled();
  });

  test.each([
    ["moved", { windowId: 20 }, MutationOutcomeKind.TAB_GONE],
    ["navigated", { url: "https://example.test/content" }, MutationOutcomeKind.TAB_GONE],
  ])("never reactivates a retry target that has %s", async (_name, changes, kind) => {
    const chromeApi = setupChrome();
    chromeApi.tabs.update.mockRejectedValueOnce(transientError());
    const adapter = createChromeAdapter({
      chromeApi,
      sleep: async () => {
        chromeApi.tabs.get.mockResolvedValue(tab(7, 0, { url: "chrome://newtab/", ...changes }));
      },
    });

    await expect(adapter.activateTab(10, 7)).resolves.toMatchObject({ kind, attempts: 2 });
    expect(chromeApi.tabs.update).toHaveBeenCalledTimes(1);
  });

  test("checks focus ownership again after retry target validation", async () => {
    const chromeApi = setupChrome();
    chromeApi.tabs.update.mockRejectedValueOnce(transientError());
    const targetRead = createDeferred();
    const validating = createDeferred();
    let ownsFocus = true;
    chromeApi.tabs.get.mockImplementationOnce(() => {
      validating.resolve();
      return targetRead.promise;
    });
    const adapter = createChromeAdapter({ chromeApi, sleep: async () => {} });
    const pending = adapter.activateTab(10, 7, () => ownsFocus);
    await validating.promise;
    ownsFocus = false;
    targetRead.resolve(tab(7, 0, { url: "chrome://newtab/" }));
    await expect(pending).resolves.toMatchObject({
      kind: MutationOutcomeKind.FATAL,
      attempts: 2,
    });
    expect(chromeApi.tabs.update).toHaveBeenCalledTimes(1);
  });

  test("does not report activation success when the returned tab moved windows", async () => {
    const chromeApi = setupChrome();
    chromeApi.tabs.update.mockResolvedValue({ id: 7, windowId: 20 });
    const adapter = createChromeAdapter({ chromeApi });

    await expect(adapter.activateTab(10, 7)).resolves.toEqual({
      kind: MutationOutcomeKind.TAB_GONE,
      attempts: 1,
      reason: "tab-not-in-window",
    });
    expect(chromeApi.tabs.update).toHaveBeenCalledWith(7, { active: true });
    expect(chromeApi.tabs.get).not.toHaveBeenCalled();
    expect(chromeApi.windows.get).not.toHaveBeenCalled();
  });

  test("fails closed when activation returns no verifiable tab identity", async () => {
    const chromeApi = setupChrome();
    chromeApi.tabs.update.mockResolvedValue(undefined);
    const adapter = createChromeAdapter({ chromeApi });

    await expect(adapter.activateTab(10, 7)).resolves.toEqual({
      kind: MutationOutcomeKind.FATAL,
      attempts: 1,
      reason: "invalid-mutation-result",
    });
  });

  test("keeps delayed activation pending until Chrome resolves it", async () => {
    const chromeApi = setupChrome();
    const deferred = createDeferred();
    chromeApi.tabs.update.mockReturnValue(deferred.promise);
    const adapter = createChromeAdapter({ chromeApi });
    const pending = adapter.activateTab(10, 7);
    let settled = false;
    void pending.finally(() => {
      settled = true;
    });

    await Promise.resolve();
    expect(settled).toBe(false);
    deferred.resolve({ id: 7, windowId: 10 });

    await expect(pending).resolves.toEqual({
      kind: MutationOutcomeKind.SUCCESS,
      attempts: 1,
    });
  });

  test("retries a transient move and returns success with the final attempt count", async () => {
    const chromeApi = setupChrome();
    chromeApi.tabs.move
      .mockRejectedValueOnce(transientError())
      .mockResolvedValueOnce({ id: 1, windowId: 10 });
    const sleeper = createCallRecorder(() => Promise.resolve());
    const adapter = createChromeAdapter({
      chromeApi,
      sleep: (ms) => sleeper.call(ms),
    });

    await expect(adapter.moveTabRight(10, 1)).resolves.toEqual({
      kind: MutationOutcomeKind.SUCCESS,
      attempts: 2,
    });
    expect(chromeApi.tabs.move).toHaveBeenCalledTimes(2);
    expect(chromeApi.windows.get).toHaveBeenCalledTimes(2);
    expect(chromeApi.tabs.get).toHaveBeenCalledTimes(2);
    expect(sleeper.calls).toHaveLength(1);
  });

  test("does not report move success if the returned tab left the window", async () => {
    const chromeApi = setupChrome();
    chromeApi.tabs.move.mockResolvedValue({ id: 1, windowId: 20 });
    const adapter = createChromeAdapter({ chromeApi });

    await expect(adapter.moveTabRight(10, 1)).resolves.toEqual({
      kind: MutationOutcomeKind.TAB_GONE,
      attempts: 1,
      reason: "tab-not-in-window",
    });
    expect(chromeApi.tabs.move).toHaveBeenCalledWith(1, { index: -1 });
  });

  test("recovers a long drag without waiting for another Chrome event", async () => {
    const chromeApi = setupChrome();
    let elapsed = 0;
    chromeApi.tabs.move.mockImplementation(async () => {
      if (elapsed < 1500) throw transientError();
      return { id: 1, windowId: 10 };
    });
    const adapter = createChromeAdapter({
      chromeApi,
      sleep: async (ms) => { elapsed += ms; },
    });
    const result = await adapter.moveTabRight(10, 1);
    expect(result.kind).toBe(MutationOutcomeKind.SUCCESS);
    expect(elapsed).toBeLessThanOrEqual(1750);
    expect(chromeApi.tabs.get).toHaveBeenCalledTimes(result.attempts);
  });

  test("reports transient exhaustion and never converts it to success", async () => {
    const chromeApi = setupChrome();
    chromeApi.tabs.move.mockRejectedValue(transientError());
    const sleeper = createCallRecorder(() => Promise.resolve());
    const adapter = createChromeAdapter({
      chromeApi,
      sleep: (ms) => sleeper.call(ms),
    });

    await expect(adapter.moveTabRight(10, 1)).resolves.toEqual({
      kind: MutationOutcomeKind.TRANSIENT_EXHAUSTED,
      attempts: 21,
    });
    expect(chromeApi.tabs.move).toHaveBeenCalledTimes(21);
    expect(sleeper.calls.map(([ms]) => ms)).toEqual([
      ...Array(4).fill(100),
      ...Array(16).fill(250),
    ]);
  });

  test("maps a tab disappearing during a mutation to tab-gone", async () => {
    const chromeApi = setupChrome();
    chromeApi.tabs.update.mockRejectedValue(new Error("No tab with id: 7."));
    const adapter = createChromeAdapter({ chromeApi });

    await expect(adapter.activateTab(10, 7)).resolves.toEqual({
      kind: MutationOutcomeKind.TAB_GONE,
      attempts: 1,
    });
    expect(chromeApi.windows.get).toHaveBeenCalledWith(10);
  });

  test("maps a window disappearing during a mutation to window-gone", async () => {
    const chromeApi = setupChrome();
    chromeApi.tabs.update.mockRejectedValue(new Error("No window with id: 10."));
    const adapter = createChromeAdapter({ chromeApi });

    await expect(adapter.activateTab(10, 7)).resolves.toEqual({
      kind: MutationOutcomeKind.WINDOW_GONE,
      attempts: 1,
    });
    expect(chromeApi.windows.get).not.toHaveBeenCalled();
  });

  test("maps an unexpected rejection to fatal after live targets still exist", async () => {
    const chromeApi = setupChrome();
    chromeApi.tabs.update.mockRejectedValue(new Error("Unexpected Chrome failure"));
    const adapter = createChromeAdapter({ chromeApi });

    await expect(adapter.activateTab(10, 7)).resolves.toEqual({
      kind: MutationOutcomeKind.FATAL,
      attempts: 1,
    });
    expect(chromeApi.windows.get).toHaveBeenCalledWith(10);
    expect(chromeApi.tabs.get).toHaveBeenCalledWith(7);
  });

  test("does not move a stale tab that now belongs to another window", async () => {
    const chromeApi = setupChrome();
    chromeApi.tabs.get.mockResolvedValue({ id: 1, windowId: 20 });
    const adapter = createChromeAdapter({ chromeApi });

    await expect(adapter.moveTabRight(10, 1)).resolves.toEqual({
      kind: MutationOutcomeKind.TAB_GONE,
      attempts: 1,
    });
    expect(chromeApi.tabs.move).not.toHaveBeenCalled();
  });

  test.each([
    { pinned: true },
    { groupId: 0 },
    { splitViewId: 0 },
    { pendingUrl: "https://example.com/" },
  ])("does not move a stale anchor with %j", async (change) => {
    const chromeApi = setupChrome();
    chromeApi.tabs.get.mockResolvedValue(tab(1, 0, { url: "chrome://newtab/", ...change }));
    const adapter = createChromeAdapter({ chromeApi });
    await expect(adapter.moveTabRight(10, 1)).resolves.toEqual({
      kind: MutationOutcomeKind.TAB_GONE,
      attempts: 1,
    });
    expect(chromeApi.tabs.move).not.toHaveBeenCalled();
  });

  test.each([{ pinned: true }, { splitViewId: 0 }])("revalidates anchor eligibility on each move retry: %j", async (change) => {
    const chromeApi = setupChrome();
    chromeApi.tabs.get
      .mockResolvedValueOnce(tab(1, 0, { url: "chrome://newtab/" }))
      .mockResolvedValueOnce(tab(1, 0, { url: "chrome://newtab/", ...change }));
    chromeApi.tabs.move.mockRejectedValueOnce(transientError());
    const adapter = createChromeAdapter({ chromeApi, sleep: async () => {} });
    await expect(adapter.moveTabRight(10, 1)).resolves.toEqual({
      kind: MutationOutcomeKind.TAB_GONE,
      attempts: 2,
    });
    expect(chromeApi.tabs.move).toHaveBeenCalledTimes(1);
  });

  test("removes only duplicate committed anchors from a populated live window", async () => {
    const chromeApi = setupChrome({
      tabs: [
        tab(1, 0, { url: "chrome://newtab/" }),
        tab(2, 1, { url: "chrome://new-tab-page/" }),
        tab(3, 2, { url: "chrome://newtab/" }),
      ],
    });
    const adapter = createChromeAdapter({ provenance: freshProvenance, chromeApi });

    await expect(adapter.removeTabs(10, [1, 2])).resolves.toEqual({
      kind: MutationOutcomeKind.SUCCESS,
      attempts: 1,
    });
    expect(chromeApi.windows.get).toHaveBeenCalledWith(10, { populate: true });
    expect(chromeApi.tabs.remove).toHaveBeenCalledWith([1, 2]);
  });

  test.each([
    ["a pinned New Tab", { url: "chrome://newtab/", pinned: true }],
    ["a grouped New Tab", { url: "chrome://newtab/", groupId: 0 }],
    ["a New Tab in Split View", { url: "chrome://newtab/", splitViewId: 0 }],
    ["ordinary content", { url: "https://example.com/" }],
    ["a pending navigation away", { url: "chrome://newtab/", pendingUrl: "https://example.com/" }],
    ["a content tab navigating to New Tab", { url: "https://example.com/", pendingUrl: "chrome://newtab/" }],
    ["an uncommitted New Tab", { url: "", pendingUrl: "chrome://newtab/" }],
  ])("preserves %s during duplicate cleanup", async (_name, target) => {
    const chromeApi = setupChrome({
      tabs: [tab(1, 0, target), tab(2, 1, { url: "chrome://newtab/" })],
    });
    const adapter = createChromeAdapter({ provenance: freshProvenance, chromeApi });

    await expect(adapter.removeTabs(10, [1])).resolves.toEqual({
      kind: MutationOutcomeKind.TAB_GONE,
      attempts: 1,
    });
    expect(chromeApi.tabs.remove).not.toHaveBeenCalled();
  });

  test("preserves a sole committed anchor during duplicate cleanup", async () => {
    const chromeApi = setupChrome({ tabs: [tab(1, 0, { url: "chrome://newtab/" })] });
    const adapter = createChromeAdapter({ provenance: freshProvenance, chromeApi });

    await expect(adapter.removeTabs(10, [1])).resolves.toEqual({
      kind: MutationOutcomeKind.TAB_GONE,
      attempts: 1,
    });
    expect(chromeApi.tabs.remove).not.toHaveBeenCalled();
  });

  test("preserves the committed anchor while the survivor is unconfirmed", async () => {
    const chromeApi = setupChrome({
      tabs: [
        tab(1, 0, { url: "chrome://newtab/" }),
        tab(2, 1, { url: "", pendingUrl: "chrome://newtab/" }),
      ],
    });
    const adapter = createChromeAdapter({ provenance: freshProvenance, chromeApi });

    await expect(adapter.removeTabs(10, [1])).resolves.toEqual({
      kind: MutationOutcomeKind.TAB_GONE,
      attempts: 1,
    });
    expect(chromeApi.tabs.remove).not.toHaveBeenCalled();
  });

  test("defers a duplicate batch if any member is no longer eligible", async () => {
    const chromeApi = setupChrome({
      tabs: [
        tab(1, 0, { url: "chrome://newtab/" }),
        tab(2, 1),
        tab(3, 2, { url: "chrome://newtab/" }),
      ],
    });
    const adapter = createChromeAdapter({ provenance: freshProvenance, chromeApi });

    await expect(adapter.removeTabs(10, [1, 2])).resolves.toEqual({
      kind: MutationOutcomeKind.TAB_GONE,
      attempts: 1,
    });
    expect(chromeApi.tabs.remove).not.toHaveBeenCalled();
  });

  test("revalidates duplicate eligibility on every removal retry", async () => {
    const chromeApi = setupChrome();
    chromeApi.windows.get
      .mockResolvedValueOnce(liveWindow([
        tab(1, 0, { url: "chrome://newtab/" }),
        tab(2, 1, { url: "chrome://newtab/" }),
      ]))
      .mockResolvedValueOnce(liveWindow([
        tab(1, 0),
        tab(2, 1, { url: "chrome://newtab/" }),
      ]));
    chromeApi.tabs.remove.mockRejectedValueOnce(transientError());
    const adapter = createChromeAdapter({ provenance: freshProvenance, chromeApi, sleep: async () => {} });

    await expect(adapter.removeTabs(10, [1])).resolves.toEqual({
      kind: MutationOutcomeKind.TAB_GONE,
      attempts: 2,
    });
    expect(chromeApi.tabs.remove).toHaveBeenCalledTimes(1);
  });

  test("returns window-gone without deleting when the target window vanished", async () => {
    const chromeApi = setupChrome();
    chromeApi.windows.get.mockRejectedValue(new Error("No window with id: 10."));
    const adapter = createChromeAdapter({ provenance: freshProvenance, chromeApi });

    await expect(adapter.removeTabs(10, [1])).resolves.toEqual({
      kind: MutationOutcomeKind.WINDOW_GONE,
      attempts: 1,
    });
    expect(chromeApi.tabs.remove).not.toHaveBeenCalled();
  });
});


describe("orphan anchor cleanup", () => {
  test("removes the sole live New Tab after a content tab moves away", async () => {
    const chromeApi = setupChrome({
      tabs: [tab(3, 0, { url: "chrome://newtab/" })],
    });
    const adapter = createChromeAdapter({ provenance: freshProvenance, chromeApi });

    await expect(adapter.removeOrphanedAnchor(10)).resolves.toEqual({
      kind: MutationOutcomeKind.SUCCESS,
      removed: true,
    });
    expect(chromeApi.tabs.remove).toHaveBeenCalledWith(3);
  });

  test("does not close a user-opened blank window without a detach request", async () => {
    const chromeApi = setupChrome({
      tabs: [tab(3, 0, { url: "chrome://newtab/" })],
    });
    const adapter = createChromeAdapter({ provenance: freshProvenance, chromeApi });
    await adapter.readWindowSnapshot(10);
    expect(chromeApi.tabs.remove).not.toHaveBeenCalled();
  });

  test("keeps windows with other tabs or no anchor", async () => {
    for (const tabs of [
      [],
      [tab(2, 0), tab(3, 1, { url: "chrome://newtab/" })],
      [tab(1, 0)],
      [tab(3, 0, { url: "chrome://newtab/", pinned: true })],
      [tab(3, 0, { url: "chrome://newtab/", groupId: 0 })],
      [tab(3, 0, { url: "chrome://newtab/", splitViewId: 0 })],
      [tab(3, 0, { url: "chrome://newtab/" }), tab(4, 1, { url: "chrome://newtab/" })],
    ]) {
      const chromeApi = setupChrome({ tabs });
      const adapter = createChromeAdapter({ provenance: freshProvenance, chromeApi });
      await expect(adapter.removeOrphanedAnchor(10)).resolves.toEqual({
        kind: MutationOutcomeKind.SUCCESS,
        removed: false,
      });
      expect(chromeApi.tabs.remove).not.toHaveBeenCalled();
    }
  });

  test("preserves a sole tab whose New Tab navigation is uncommitted", async () => {
    const chromeApi = setupChrome({
      tabs: [tab(3, 0, { pendingUrl: "chrome://newtab/" })],
    });
    const adapter = createChromeAdapter({ provenance: freshProvenance, chromeApi, sleep: async () => {} });

    await expect(adapter.removeOrphanedAnchor(10)).resolves.toEqual({
      kind: MutationOutcomeKind.SUCCESS,
      removed: false,
    });
    expect(chromeApi.tabs.remove).not.toHaveBeenCalled();
  });

  test("allows a pending orphan anchor to commit within the bounded observation period", async () => {
    const loading = liveWindow([tab(3, 0, { url: "", pendingUrl: "chrome://newtab/" })]);
    const committed = liveWindow([tab(3, 0, { url: "chrome://newtab/" })]);
    const chromeApi = setupChrome({ window: loading });
    chromeApi.windows.get
      .mockResolvedValueOnce(loading)
      .mockResolvedValueOnce(loading)
      .mockResolvedValueOnce(loading)
      .mockResolvedValueOnce(committed);
    const adapter = createChromeAdapter({ provenance: freshProvenance, chromeApi, sleep: async () => {} });

    await expect(adapter.removeOrphanedAnchor(10)).resolves.toEqual({
      kind: MutationOutcomeKind.SUCCESS,
      removed: true,
    });
    expect(chromeApi.tabs.remove).toHaveBeenCalledWith(3);
  });

  test("preserves a window that gains a tab during the orphan observation period", async () => {
    const loading = liveWindow([tab(3, 0, { url: "", pendingUrl: "chrome://newtab/" })]);
    const occupied = liveWindow([tab(3, 0, { url: "chrome://newtab/" }), tab(4, 1)]);
    const chromeApi = setupChrome({ window: loading });
    chromeApi.windows.get
      .mockResolvedValueOnce(loading)
      .mockResolvedValueOnce(loading)
      .mockResolvedValueOnce(loading)
      .mockResolvedValueOnce(occupied);
    const adapter = createChromeAdapter({ provenance: freshProvenance, chromeApi, sleep: async () => {} });

    await expect(adapter.removeOrphanedAnchor(10)).resolves.toEqual({
      kind: MutationOutcomeKind.SUCCESS,
      removed: false,
    });
    expect(chromeApi.tabs.remove).not.toHaveBeenCalled();
  });

  test("a newly attached tab detected on the final read prevents removal", async () => {
    const orphan = liveWindow([tab(3, 0, { url: "chrome://newtab/" })]);
    const occupied = liveWindow([
      tab(4, 0),
      tab(3, 1, { url: "chrome://newtab/" }),
    ]);
    const chromeApi = setupChrome({ window: orphan });
    // Initial snapshot, target window validation, final snapshot.
    chromeApi.windows.get
      .mockResolvedValueOnce(orphan)
      .mockResolvedValueOnce(orphan)
      .mockResolvedValueOnce(occupied);
    const adapter = createChromeAdapter({ provenance: freshProvenance, chromeApi });

    await expect(adapter.removeOrphanedAnchor(10)).resolves.toEqual({
      kind: MutationOutcomeKind.SUCCESS,
      removed: false,
    });
    expect(chromeApi.tabs.remove).not.toHaveBeenCalled();
  });

  test("missing windows cannot trigger an extra remove", async () => {
    const chromeApi = setupChrome();
    chromeApi.windows.get.mockRejectedValue(new Error("No window with id: 10"));
    const adapter = createChromeAdapter({ provenance: freshProvenance, chromeApi });
    await expect(adapter.removeOrphanedAnchor(10)).resolves.toEqual(
      expect.objectContaining({ kind: MutationOutcomeKind.WINDOW_GONE })
    );
    expect(chromeApi.tabs.remove).not.toHaveBeenCalled();
  });
});


describe("moved-tab anchor classification", () => {
  test("classifies a moved New Tab independently of unseeded controller state", async () => {
    const chromeApi = setupChrome();
    chromeApi.tabs.get.mockResolvedValue({
      id: 88,
      windowId: 20,
      url: "chrome://newtab/",
    });
    const adapter = createChromeAdapter({ chromeApi });
    await expect(adapter.readTabAnchorStatus(88)).resolves.toEqual({
      kind: MutationOutcomeKind.SUCCESS,
      isAnchor: true,
      windowId: 20,
      active: false,
    });
  });

  test("a pending navigation away from New Tab is not classified as an anchor", async () => {
    const chromeApi = setupChrome();
    chromeApi.tabs.get.mockResolvedValue({
      id: 88,
      windowId: 20,
      url: "chrome://newtab/",
      pendingUrl: "https://example.com/",
      active: true,
    });
    const adapter = createChromeAdapter({ chromeApi });
    await expect(adapter.readTabAnchorStatus(88)).resolves.toEqual({
      kind: MutationOutcomeKind.SUCCESS,
      isAnchor: false,
      windowId: 20,
      active: true,
    });
  });

  test("a missing moved tab fails closed", async () => {
    const chromeApi = setupChrome();
    chromeApi.tabs.get.mockRejectedValue(new Error("No tab with id: 88"));
    const adapter = createChromeAdapter({ chromeApi });
    await expect(adapter.readTabAnchorStatus(88)).resolves.toEqual({
      kind: MutationOutcomeKind.TAB_GONE,
    });
  });
});

describe("history-safe destructive cleanup", () => {
  test("never closes an unknown duplicate or orphan, even when committed", async () => {
    const chromeApi = setupChrome({ tabs: [
      tab(1, 0, { url: "chrome://newtab/" }),
      tab(2, 1, { url: "chrome://newtab/" }),
    ] });
    const adapter = createChromeAdapter({ chromeApi });
    expect((await adapter.removeTabs(10, [1])).kind).toBe(MutationOutcomeKind.TAB_GONE);
    chromeApi.windows.get.mockResolvedValue(liveWindow([tab(1, 0, { url: "chrome://newtab/" })]));
    expect(await adapter.removeOrphanedAnchor(10)).toEqual({ kind: MutationOutcomeKind.SUCCESS, removed: false });
    expect(chromeApi.tabs.remove).not.toHaveBeenCalled();
  });

  test("a fresh anchor can be removed to preserve the returned tab", async () => {
    const chromeApi = setupChrome({ tabs: [
      tab(1, 0, { url: "chrome://newtab/" }),
      tab(2, 1, { url: "chrome://newtab/" }),
    ] });
    const provenance = {
      ...freshProvenance,
      classify: t => ({ removable: t.id === 2, preferred: t.id === 1 }),
      isFresh: id => id === 2,
    };
    const adapter = createChromeAdapter({ chromeApi, provenance });
    expect((await adapter.removeTabs(10, [1])).kind).toBe(MutationOutcomeKind.TAB_GONE);
    expect((await adapter.removeTabs(10, [2])).kind).toBe(MutationOutcomeKind.SUCCESS);
    expect(chromeApi.tabs.remove).toHaveBeenCalledExactlyOnceWith([2]);
  });
});
