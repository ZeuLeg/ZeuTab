import { describe, expect, test, vi } from "vitest";
import { createChromeAdapter } from "../dist/src/chrome-adapter.js";
import { createAnchorProvenance } from "../dist/src/anchor-provenance.js";
import { createWindowControllerRuntime } from "../dist/src/window-controller-runtime.js";

const NTP = "chrome://newtab/";
const WINDOW_ID = 10;
const ANCHOR_ID = 51;
const TAB_COUNT = 51;

function fixture() {
  const tabs = Array.from({ length: TAB_COUNT }, (_, index) => ({
    id: index + 1, windowId: WINDOW_ID, index, active: index === 0,
    url: index === TAB_COUNT - 1 ? NTP : "https://example.test/",
    pinned: false, groupId: -1, status: "complete",
  }));
  const window = { id: WINDOW_ID, type: "normal", tabs };
  const chromeApi = {
    windows: {
      get: vi.fn(async () => structuredClone(window)),
      getAll: vi.fn(async () => [structuredClone(window)]),
    },
    tabs: {
      get: vi.fn(async (id) => structuredClone(tabs.find(tab => tab.id === id))),
      create: vi.fn(async () => {
        const tab = { id: 99, windowId: WINDOW_ID, index: tabs.length, active: false, url: NTP, pinned: false, groupId: -1 };
        tabs.push(tab);
        return structuredClone(tab);
      }),
      move: vi.fn(async () => { throw new Error("Unexpected move"); }),
      remove: vi.fn(async () => { throw new Error("Unexpected removal"); }),
      update: vi.fn(async () => { throw new Error("Unexpected activation"); }),
    },
  };
  const provenance = createAnchorProvenance();
  const adapter = createChromeAdapter({ chromeApi, provenance });
  const sessionStore = {
    readActiveTabHint: vi.fn(async () => null),
    seedActiveTabHint: vi.fn(async () => undefined),
    writeActiveTabHint: vi.fn(async () => undefined),
    clearWindow: vi.fn(async () => undefined),
  };
  const runtime = createWindowControllerRuntime({ adapter, sessionStore, provenance });
  return { tabs, chromeApi, provenance, runtime };
}

async function settle() {
  // A complete reconciliation from our immediate mocked Chrome API settles
  // within this microtask budget; no timers or clock comparisons are needed.
  for (let turn = 0; turn < 60; turn++) await Promise.resolve();
}

async function warmFixture() {
  const f = fixture();
  await f.runtime.bootstrapAllWindows();
  await settle();
  expect(f.runtime.getControllerState(WINDOW_ID)).toMatchObject({
    anchorTabId: ANCHOR_ID,
    reconciliation: { requested: false, operation: null },
  });
  f.chromeApi.windows.get.mockClear();
  return f;
}

describe("Chrome API work for tab metadata updates", () => {
  test("100 isolated harmless metadata updates across a 51-tab window require no populated window reads or mutations", async () => {
    const f = await warmFixture();
    const updates = [
      { title: "Changed title" },
      { favIconUrl: "https://example.test/icon.png" },
      { audible: true },
      { mutedInfo: { muted: true } },
      { autoDiscardable: false },
    ];
    for (let index = 0; index < 100; index++) {
      const tab = f.tabs[index % 50];
      const change = updates[index % updates.length];
      f.runtime.handleUpdated(tab.id, change, { ...tab, ...change });
      await settle();
    }
    const populatedReads = f.chromeApi.windows.get.mock.calls.filter(([, options]) => options?.populate === true).length;
    console.log("ZEUTAB_METADATA_BENCHMARK", JSON.stringify({
      updates: 100, tabs: TAB_COUNT, populatedReads,
      tabPayloads: populatedReads * TAB_COUNT,
    }));
    expect(populatedReads).toBe(0);
    expect(f.chromeApi.tabs.create).not.toHaveBeenCalled();
    expect(f.chromeApi.tabs.remove).not.toHaveBeenCalled();
    expect(f.chromeApi.tabs.move).not.toHaveBeenCalled();
    expect(f.chromeApi.tabs.update).not.toHaveBeenCalled();
    expect(f.runtime.getControllerState(WINDOW_ID)?.anchorTabId).toBe(ANCHOR_ID);
  });

  test.each([
    { url: "https://example.test/next" },
    { status: "loading" },
    { status: "complete", title: "Changed" },
    { pinned: true },
    { groupId: 7 },
    { splitViewId: 0 },
    { discarded: true },
    { frozen: true },
    { futureUnknownFlag: true },
    {},
  ])("does not optimize away a relevant, combined, or unknown update: %j", async (change) => {
    const f = await warmFixture();
    const tab = f.tabs[0];
    Object.assign(tab, change);
    f.runtime.handleUpdated(tab.id, change, tab);
    await settle();
    expect(f.chromeApi.windows.get).toHaveBeenCalledWith(WINDOW_ID, { populate: true });
  });

  test("preserves navigation evidence even when a fresh tab only reports a title update", async () => {
    const f = await warmFixture();
    // Simulate an extension-created ID that appeared after warm bootstrap,
    // rather than a content ID already disqualified by the live snapshot.
    const tab = { ...f.tabs[0], id: 52 };
    f.tabs[0] = tab;
    f.provenance.ownedCreated({ ...tab, url: NTP });
    expect(f.provenance.isFresh(tab.id)).toBe(true);
    f.runtime.handleUpdated(tab.id, { title: "New content" }, tab);
    expect(f.provenance.isFresh(tab.id)).toBe(false);
    await settle();
    expect(f.chromeApi.windows.get).toHaveBeenCalledWith(WINDOW_ID, { populate: true });
  });

  test("an anchor that navigates away is repaired even if only a title update was supplied", async () => {
    const f = await warmFixture();
    const tab = f.tabs.at(-1);
    tab.url = "https://example.test/navigated";
    f.runtime.handleUpdated(tab.id, { title: "New content" }, tab);
    await settle();
    expect(f.chromeApi.tabs.create).toHaveBeenCalled();
    expect(f.runtime.getControllerState(WINDOW_ID)?.anchorTabId).toBe(99);
  });

  test.each([
    { url: "", pendingUrl: NTP },
    { url: NTP, pendingUrl: "https://example.test/" },
    { url: undefined },
  ])("still reconciles a pending New Tab or unknown URL: %j", async (fields) => {
    const f = await warmFixture();
    const tab = f.tabs[0];
    f.runtime.handleUpdated(tab.id, { title: "Changed" }, { ...tab, ...fields });
    await settle();
    expect(f.chromeApi.windows.get).toHaveBeenCalledWith(WINDOW_ID, { populate: true });
  });

  test("does not skip a cosmetic update when the window is not yet verified", async () => {
    const f = fixture();
    const tab = f.tabs[0];
    f.runtime.handleUpdated(tab.id, { title: "Changed" }, tab);
    await settle();
    expect(f.runtime.hasController(WINDOW_ID)).toBe(true);
    expect(f.chromeApi.windows.get).toHaveBeenCalledWith(WINDOW_ID, { populate: true });
  });
});
