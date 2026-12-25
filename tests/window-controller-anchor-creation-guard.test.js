import { describe, expect, test, vi } from "vitest";
import { createAnchorProvenance } from "../dist/src/anchor-provenance.js";
import { createChromeAdapter } from "../dist/src/chrome-adapter.js";
import { createWindowControllerRuntime } from "../dist/src/window-controller-runtime.js";
import { createWindowControllerSessionStore } from "../dist/src/window-controller-session.js";

const native = "chrome://newtab/";
const ordinary = "https://example.test/content";
const redirected = "https://example.test/redirect";
const tab = (id, index, windowId, url, active = false) => ({
  id, index, windowId, url, active, pinned: false, groupId: -1,
});
const window = (id) => ({ id, type: "normal", tabs: [tab(id, 0, id, ordinary, true)] });

async function settle() {
  for (let i = 0; i < 1000; i++) await Promise.resolve();
}

function createFixture({ laggingCreationSnapshot = false } = {}) {
  let runtime;
  let nextId = 100;
  let populatedReadsAfterRedirect = 0;
  const wins = [window(10), window(20)];
  const state = {};
  const storageSession = {
    get: async (key) => ({ [key]: state[key] }),
    set: async (values) => Object.assign(state, values),
    remove: async (key) => { delete state[key]; },
  };
  const conflict = new Set([10]);
  const counts = new Map();
  const chromeApi = {
    windows: {
      get: async (id, options) => {
        const w = wins.find(w => w.id === id);
        // Chromium can expose overlapping committed and pending URL states.
        // Let planning observe the redirect, then briefly expose the old NTP
        // on the adapter's next populated read without any user interaction.
        if (laggingCreationSnapshot && id === 10 && options?.populate &&
            counts.get(id) > 0 && ++populatedReadsAfterRedirect === 2) {
          const candidate = w.tabs.at(-1);
          return {
            ...w,
            tabs: w.tabs.map(t => t.id === candidate.id ?
              { ...t, url: "", pendingUrl: native } : { ...t }),
          };
        }
        return w;
      },
      getAll: async () => wins,
    },
    tabs: {
      get: async id => wins.flatMap(w => w.tabs).find(t => t.id === id),
      create: vi.fn(async ({ windowId, active, url }) => {
        const w = wins.find(w => w.id === windowId);
        const n = (counts.get(windowId) ?? 0) + 1;
        counts.set(windowId, n);
        if (windowId === 10) populatedReadsAfterRedirect = 0;
        // Test safety fence: without the fix stop the runtime after 6 creations.
        const created = tab(++nextId, w.tabs.length, windowId, url, active);
        w.tabs.push(created);
        runtime.handleCreated({ ...created });
        if (conflict.has(windowId)) {
          created.url = redirected;
          runtime.handleUpdated(created.id, { url: redirected }, { ...created });
        }
        if (n >= 6 && conflict.has(windowId)) runtime.dispose();
        return { ...created };
      }),
      update: vi.fn(),
      move: vi.fn(async id => {
        const w = wins.find(w => w.tabs.some(t => t.id === id));
        const moved = w.tabs.find(t => t.id === id);
        w.tabs = w.tabs.filter(t => t.id !== id);
        w.tabs.push(moved);
        w.tabs.forEach((t, i) => { t.index = i; });
        return { ...moved };
      }),
      remove: vi.fn(async ids => {
        for (const id of [].concat(ids)) {
          const w = wins.find(w => w.tabs.some(t => t.id === id));
          w.tabs = w.tabs.filter(t => t.id !== id);
          w.tabs.forEach((t, i) => { t.index = i; });
          await runtime.handleRemoved(id, { windowId: w.id, isWindowClosing: false });
        }
      }),
    },
  };
  let store;
  const start = async () => {
    store = createWindowControllerSessionStore({ storageSession });
    const provenance = createAnchorProvenance({});
    const adapter = createChromeAdapter({ chromeApi, provenance, sessionStore: store });
    runtime = createWindowControllerRuntime({ adapter, provenance, sessionStore: store });
    await runtime.bootstrapAllWindows();
    await settle();
    await store.drain();
    await settle();
  };
  const stop = async () => { runtime.dispose(); await store.drain(); };
  const activate = (windowId, tabId) => {
    const w = wins.find(w => w.id === windowId);
    for (const t of w.tabs) t.active = t.id === tabId;
    runtime.handleActivated({ windowId, tabId });
  };
  const updated = (windowId, tabId, url) => {
    const t = wins.find(w => w.id === windowId).tabs.find(t => t.id === tabId);
    t.url = url;
    runtime.handleUpdated(tabId, { url }, { ...t });
  };
  return { start, stop, activate, updated, wins, counts, conflict, chromeApi, state,
    get runtime() { return runtime; }, get store() { return store; } };
}

describe("anchor creation circuit breaker", () => {
  test("stops consecutive redirected background creations per window, even across a worker restart", async () => {
    const f = createFixture();
    await f.start();
    try {
      expect(f.counts.get(10)).toBe(3);
      expect(f.counts.get(20)).toBe(1);
      expect(f.wins[0].tabs.map(t => t.url)).toEqual([ordinary, redirected, redirected, redirected]);
      expect(f.chromeApi.tabs.remove).not.toHaveBeenCalled();
      expect(f.chromeApi.tabs.update).not.toHaveBeenCalled();
      await f.stop();
      await f.start();
      expect(f.counts.get(10)).toBe(3);
      expect(f.counts.get(20)).toBe(1);
      // Opening a real foreground native NTP provides explicit recovery evidence.
      f.conflict.delete(10);
      const restored = tab(300, f.wins[0].tabs.length, 10, native, false);
      f.wins[0].tabs.push(restored);
      f.activate(10, restored.id);
      f.runtime.handleCreated(restored);
      await settle();
      await f.store.drain();
      f.updated(10, restored.id, ordinary);
      await settle();
      await f.store.drain();
      expect(f.counts.get(10)).toBe(4);
      expect(f.wins[0].tabs.at(-1).url).toBe(native);
    } finally { await f.stop(); }
  });

  test("counts delayed redirects even after an owned background NTP initially appears healthy", async () => {
    const f = createFixture();
    f.conflict.clear();
    await f.start();
    try {
      for (let i = 0; i < 3; i++) {
        const candidate = f.wins[0].tabs.at(-1);
        expect(candidate.url).toBe(native);
        expect(candidate.active).toBe(false);
        f.runtime.handleUpdated(candidate.id, { status: "complete" }, { ...candidate });
        await settle();
        f.updated(10, candidate.id, redirected);
        await settle();
        await f.store.drain();
      }
      expect(f.counts.get(10)).toBe(3);
      expect(f.wins[0].tabs.map(t => t.url)).toEqual([ordinary, redirected, redirected, redirected]);
      expect(f.chromeApi.tabs.remove).not.toHaveBeenCalled();
      // Merely focusing redirected content cannot unlock a latched window.
      f.activate(10, f.wins[0].tabs.at(-1).id);
      await settle();
      await f.store.drain();
      expect(f.counts.get(10)).toBe(3);
      // A stale formerly native URL event is not current recovery evidence.
      const actual = f.wins[0].tabs.at(-1);
      f.runtime.handleUpdated(actual.id, { url: native }, { ...actual, url: native });
      await settle();
      await f.store.drain();
      expect(f.counts.get(10)).toBe(3);
      expect(f.state["anchorCreation:10"].blocked).toBe(true);
    } finally { await f.stop(); }
  });

  test("a temporarily native-looking background snapshot must not replenish the owned-creation budget", async () => {
    const f = createFixture({ laggingCreationSnapshot: true });
    await f.start();
    try {
      expect(f.counts.get(10)).toBe(3);
      expect(f.state["anchorCreation:10"].blocked).toBe(true);
      expect(f.wins[0].tabs.map(t => t.url)).toEqual([ordinary, redirected, redirected, redirected]);
      expect(f.chromeApi.tabs.remove).not.toHaveBeenCalled();
    } finally { await f.stop(); }
  });

  test("a stale foreground native event cannot reset a partially consumed creation budget", async () => {
    const f = createFixture();
    f.conflict.clear();
    await f.start();
    try {
      const first = f.wins[0].tabs.at(-1);
      f.updated(10, first.id, redirected);
      await settle();
      await f.store.drain();
      expect(f.counts.get(10)).toBe(2);
      expect(f.state["anchorCreation:10"].count).toBe(2);
      // The original foreground content tab never became a native NTP.
      // Simulate Chrome delivering a formerly-native snapshot late.
      const foreground = f.wins[0].tabs[0];
      f.runtime.handleUpdated(foreground.id, { url: native }, { ...foreground, url: native });
      await settle();
      await f.store.drain();
      expect(f.state["anchorCreation:10"]?.count).toBe(2);
      const second = f.wins[0].tabs.at(-1);
      f.updated(10, second.id, redirected);
      await settle();
      await f.store.drain();
      const third = f.wins[0].tabs.at(-1);
      f.updated(10, third.id, redirected);
      await settle();
      await f.store.drain();
      expect(f.counts.get(10)).toBe(3);
      expect(f.state["anchorCreation:10"].blocked).toBe(true);
    } finally { await f.stop(); }
  });

  test("automatic native duplicate cleanup does not replenish the creation budget after worker restart", async () => {
    const f = createFixture();
    f.conflict.clear();
    await f.start();
    try {
      const first = f.wins[0].tabs.at(-1);
      f.updated(10, first.id, redirected);
      await settle();
      await f.store.drain();
      const second = f.wins[0].tabs.at(-1);
      expect(f.counts.get(10)).toBe(2);
      // Chrome 115 briefly reports the previous candidate as native again.
      // It has navigation history and is protected; the second owned,
      // committed fresh NTP is the duplicate selected for safe cleanup.
      f.updated(10, first.id, native);
      await settle();
      await f.store.drain();
      expect(f.chromeApi.tabs.remove).toHaveBeenCalledWith([second.id]);
      expect(f.wins[0].tabs.some(t => t.id === second.id)).toBe(false);
      await f.stop();
      await f.start();
      f.updated(10, first.id, redirected);
      await settle();
      await f.store.drain();
      expect(f.counts.get(10)).toBe(3);
      const third = f.wins[0].tabs.at(-1);
      f.updated(10, third.id, redirected);
      await settle();
      await f.store.drain();
      expect(f.counts.get(10)).toBe(3);
      expect(f.state["anchorCreation:10"].blocked).toBe(true);
      expect(f.wins[0].tabs.map(t => t.url)).toEqual([ordinary, redirected, redirected]);
    } finally { await f.stop(); }
  });

  test("explicit user close of a native anchor permits normal reopening", async () => {
    const f = createFixture();
    f.conflict.clear();
    await f.start();
    try {
      for (let i = 0; i < 5; i++) {
        const anchor = f.wins[0].tabs.at(-1);
        f.wins[0].tabs.pop();
        await f.runtime.handleRemoved(anchor.id, { windowId: 10, isWindowClosing: false });
        await settle();
        await f.store.drain();
      }
      expect(f.counts.get(10)).toBe(6);
      expect(f.wins[0].tabs.at(-1).url).toBe(native);
    } finally { await f.stop(); }
  });

  test("does not count normal repeated navigation through anchors the user activates", async () => {
    const f = createFixture();
    f.conflict.clear();
    await f.start();
    try {
      for (let i = 0; i < 5; i++) {
        const anchor = f.wins[0].tabs.at(-1);
        f.activate(10, anchor.id);
        // User consumes an anchor and then switches away before reconciliation.
        f.updated(10, anchor.id, ordinary);
        f.activate(10, 10);
        await settle();
        await f.store.drain();
      }
      expect(f.counts.get(10)).toBe(6);
      expect(f.wins[0].tabs.at(-1).url).toBe(native);
    } finally { await f.stop(); }
  });
});
