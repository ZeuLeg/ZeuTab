import { afterEach, describe, expect, test, vi } from "vitest";
import { createAnchorProvenance } from "../dist/src/anchor-provenance.js";
import { createConsentGate, CONSENT_VERSION } from "../dist/src/consent.js";
import { planReconciliation, ReconcilePlanKind } from "../dist/src/reconcile-plan.js";

const NTP = "chrome://newtab/";
const PAGE = "https://example.com/";
const tab = (id, extras = {}) => ({ id, windowId: 10, url: NTP, active: true, pinned: false, groupId: -1, ...extras });
function storage(initial = {}) {
  const data = { ...initial };
  return {
    get: vi.fn(async key => ({ [key]: structuredClone(data[key]) })),
    set: vi.fn(async values => { Object.assign(data, structuredClone(values)); }),
    remove: vi.fn(async key => { delete data[key]; }),
    data,
  };
}

afterEach(() => vi.unstubAllGlobals());

describe("anchor freshness provenance", () => {
  test("only observed uncommitted births or extension-created anchors qualify", () => {
    const p = createAnchorProvenance();
    p.created(tab(1, { url: "", pendingUrl: NTP }));
    p.created(tab(2)); // restored or cloned page, history unknown
    p.ownedCreated(tab(3));
    expect(p.classify(tab(1)).removable).toBe(true);
    expect(p.classify(tab(2)).removable).toBe(false);
    expect(p.classify(tab(3)).removable).toBe(true);
    expect(p.classify(tab(4)).removable).toBe(false);
  });

  test("a pending departure permanently protects the tab and a return prefers it", () => {
    const p = createAnchorProvenance();
    p.ownedCreated(tab(1));
    p.updated(tab(1, { pendingUrl: PAGE }), { status: "loading" });
    p.updated(tab(1), { url: NTP });
    expect(p.classify(tab(1))).toEqual({ removable: false, preferred: true });
    p.ownedCreated(tab(1)); // late create completion cannot overwrite navigation evidence
    expect(p.isFresh(1)).toBe(false);
  });

  test("an observed normal page or user organization is never made disposable", () => {
    const p = createAnchorProvenance();
    for (const [id, extras] of [[1, { url: PAGE }], [2, { pinned: true }], [3, { groupId: 5 }], [4, { splitViewId: 0 }]]) {
      p.ownedCreated(tab(id));
      p.classify(tab(id, extras));
      expect(p.classify(tab(id)).removable).toBe(false);
    }
  });

  test("joining and leaving a Split View never restores disposable freshness", () => {
    const p = createAnchorProvenance();
    p.ownedCreated(tab(1, { splitViewId: -1 }));
    expect(p.isFresh(1)).toBe(true);
    p.updated(tab(1, { splitViewId: 0 }), { splitViewId: 0 });
    expect(p.isFresh(1)).toBe(false);
    p.updated(tab(1, { splitViewId: -1 }), { splitViewId: -1 });
    p.ownedCreated(tab(1)); // A late creation result cannot undo protection.
    expect(p.classify(tab(1)).removable).toBe(false);
  });

  test("a new runtime does not inherit freshness, but still recognizes new births", () => {
    const first = createAnchorProvenance();
    first.ownedCreated(tab(1));
    expect(first.classify(tab(1)).removable).toBe(true);

    const second = createAnchorProvenance();
    expect(second.classify(tab(1)).removable).toBe(false);
    second.created(tab(2, { url: "", pendingUrl: NTP }));
    expect(second.classify(tab(2)).removable).toBe(true);
    expect(planReconciliation({
      windowType: "normal",
      tabs: [1, 2].map((id, index) => ({
        id, index, isAnchor: true, ...second.classify(tab(id)),
      })),
    })).toEqual({
      kind: ReconcilePlanKind.REMOVE_DUPLICATES_THEN_MOVE,
      survivorTabId: 1,
      duplicateTabIds: [2],
    });
  });

  test("removed tabs and late creation completions never become disposable again", () => {
    const p = createAnchorProvenance();
    p.ownedCreated(tab(1));
    p.removed(1);
    p.ownedCreated(tab(1));
    expect(p.classify(tab(1)).removable).toBe(false);
  });

  test("revoking consent disables previous in-memory evidence immediately", () => {
    let enabled = true;
    const p = createAnchorProvenance({ isActive: () => enabled });
    p.ownedCreated(tab(1));
    expect(p.isFresh(1)).toBe(true);
    enabled = false;
    expect(p.isFresh(1)).toBe(false);
    p.ownedCreated(tab(2));
    expect(p.isFresh(2)).toBe(false);
  });
});

describe("stale freshness is not destructive authority", () => {
  test("cannot resurrect a used tab after both invalidation writes fail and the worker restarts", async () => {
    const s = storage({ freshAnchorTabIds: [11] });
    s.set.mockRejectedValue(new Error("write failed"));
    s.remove.mockRejectedValue(new Error("remove failed"));
    vi.stubGlobal("chrome", { storage: { session: s } });

    const p = createAnchorProvenance();
    p.ownedCreated(tab(11));
    p.updated(tab(11, { url: PAGE }), { url: PAGE });
    p.updated(tab(11), { url: NTP });
    expect(p.isFresh(11)).toBe(false);

    const afterWake = createAnchorProvenance();
    // Give any accidental async storage work a chance to settle.
    await new Promise(resolve => setImmediate(resolve));
    expect(afterWake.classify(tab(11)).removable).toBe(false);
    expect(s.data.freshAnchorTabIds).toEqual([11]);
    expect(s.get).not.toHaveBeenCalled();
    expect(s.set).not.toHaveBeenCalled();
    expect(s.remove).not.toHaveBeenCalled();
  });

  test("freshness does not depend on storage being available even on a read failure", () => {
    const s = storage();
    s.get.mockRejectedValue(new Error("read failed"));
    vi.stubGlobal("chrome", { storage: { session: s } });
    const p = createAnchorProvenance();
    p.created(tab(1, { url: "", pendingUrl: NTP }));
    expect(p.isFresh(1)).toBe(true);
    expect(s.get).not.toHaveBeenCalled();
  });

  test("re-enabling consent after a failed session clear cannot authorize old IDs", async () => {
    const s = storage({ freshAnchorTabIds: [21] });
    vi.stubGlobal("chrome", { storage: { session: s } });
    const runtimes = [];
    const clearSession = vi.fn(async () => { throw new Error("clear failed"); });
    const onError = vi.fn();
    const gate = createConsentGate({
      load: async () => CONSENT_VERSION,
      start: (isActive) => {
        const runtime = createAnchorProvenance({ isActive });
        runtimes.push(runtime);
        return { runtime, stop: async () => {} };
      },
      clearSession,
      onError,
    });
    await gate.initialize();
    runtimes[0].ownedCreated(tab(21));
    expect(runtimes[0].isFresh(21)).toBe(true);
    gate.change(undefined);
    expect(runtimes[0].isFresh(21)).toBe(false);
    gate.change(CONSENT_VERSION);
    await new Promise(resolve => setImmediate(resolve));
    expect(clearSession).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(runtimes).toHaveLength(2);
    expect(s.data.freshAnchorTabIds).toEqual([21]);
    expect(runtimes[1].classify(tab(21)).removable).toBe(false);
    expect(s.get).not.toHaveBeenCalled();
  });
});
