import { describe, expect, test, vi } from "vitest";
import { createAnchorProvenance } from "../dist/src/anchor-provenance.js";
import { createDeferred } from "./support/deterministic-operations.js";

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

describe("anchor freshness provenance", () => {
  test("only observed uncommitted births or extension-created anchors qualify", async () => {
    const p = createAnchorProvenance({ storageSession: storage() });
    await p.ready;
    p.created(tab(1, { url: "", pendingUrl: NTP }));
    p.created(tab(2)); // restored or cloned page, history unknown
    p.ownedCreated(tab(3));
    expect(p.classify(tab(1)).removable).toBe(true);
    expect(p.classify(tab(2)).removable).toBe(false);
    expect(p.classify(tab(3)).removable).toBe(true);
    expect(p.classify(tab(4)).removable).toBe(false);
  });

  test("a pending departure permanently protects the tab and a return prefers it", async () => {
    const p = createAnchorProvenance({ storageSession: storage() });
    await p.ready;
    p.ownedCreated(tab(1));
    p.updated(tab(1, { pendingUrl: PAGE }), { status: "loading" });
    p.updated(tab(1), { url: NTP });
    expect(p.classify(tab(1))).toEqual({ removable: false, preferred: true });
    p.ownedCreated(tab(1)); // late create completion cannot overwrite navigation evidence
    expect(p.isFresh(1)).toBe(false);
  });

  test("an observed normal page or user organization is never made disposable", async () => {
    const p = createAnchorProvenance({ storageSession: storage() });
    await p.ready;
    for (const [id, extras] of [[1, { url: PAGE }], [2, { pinned: true }], [3, { groupId: 5 }]]) {
      p.ownedCreated(tab(id));
      p.classify(tab(id, extras));
      expect(p.classify(tab(id)).removable).toBe(false);
    }
  });

  test("keeps only numeric fresh IDs across worker wake and removes stale IDs", async () => {
    const s = storage();
    const first = createAnchorProvenance({ storageSession: s });
    await first.ready;
    first.ownedCreated(tab(1));
    first.ownedCreated(tab(2));
    first.updated(tab(1, { url: PAGE }), { url: PAGE });
    await first.drain();
    expect(s.data).toEqual({ freshAnchorTabIds: [2] });
    const second = createAnchorProvenance({ storageSession: s });
    await second.ready;
    expect(second.classify(tab(1)).removable).toBe(false);
    expect(second.classify(tab(2)).removable).toBe(true);
    second.removed(2);
    await second.drain();
    expect(s.data).toEqual({ freshAnchorTabIds: [] });
  });

  test("a wake-time navigation cannot resurrect a stale persisted fresh ID", async () => {
    const s = storage();
    const read = createDeferred();
    s.get.mockReturnValueOnce(read.promise);
    const p = createAnchorProvenance({ storageSession: s });
    p.updated(tab(1, { url: PAGE }), { url: PAGE });
    read.resolve({ freshAnchorTabIds: [1, 2] });
    await p.ready;
    expect(p.isFresh(1)).toBe(false);
    expect(p.isFresh(2)).toBe(true);
    await p.drain();
    expect(s.data.freshAnchorTabIds).toEqual([2]);
  });

  test("storage failure disables disposal instead of trusting unavailable evidence", async () => {
    const s = storage();
    s.set.mockRejectedValueOnce(new Error("write failed"));
    const p = createAnchorProvenance({ storageSession: s });
    await p.ready;
    p.ownedCreated(tab(1));
    await p.drain();
    expect(p.isFresh(1)).toBe(false);
    p.ownedCreated(tab(2));
    expect(p.isFresh(2)).toBe(false);
  });

  test("missing consent disables classification and persisted writes", async () => {
    let enabled = true;
    const s = storage();
    const p = createAnchorProvenance({ storageSession: s, isActive: () => enabled });
    await p.ready;
    p.ownedCreated(tab(1));
    enabled = false;
    await p.drain();
    expect(p.isFresh(1)).toBe(false);
    expect(s.set).not.toHaveBeenCalled();
  });
});
