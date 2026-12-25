import { describe, expect, test, vi } from "vitest";
import { createWindowControllerSessionStore } from "../dist/src/window-controller-session.js";
import { createDeferred } from "./support/deterministic-operations.js";

function createStorage(initial = {}) {
  const state = { ...initial };
  return {
    state,
    get: vi.fn(async (key) => ({ [key]: state[key] })),
    set: vi.fn(async (values) => Object.assign(state, values)),
    remove: vi.fn(async (key) => {
      delete state[key];
    }),
  };
}

describe("WindowController storage.session recovery hints", () => {
  test("bootstrap seeding never overwrites an existing pre-wake active hint", async () => {
    const storage = createStorage({ "windowState:10": { activeTabId: 1 } });
    const store = createWindowControllerSessionStore({ storageSession: storage });

    await store.seedActiveTabHint(10, 2);

    expect(storage.state["windowState:10"]).toEqual({ activeTabId: 1 });
  });

  test("activation writes replace the recovery hint", async () => {
    const storage = createStorage({ "windowState:10": { activeTabId: 1 } });
    const store = createWindowControllerSessionStore({ storageSession: storage });

    await store.writeActiveTabHint(10, 2);

    expect(await store.readActiveTabHint(10)).toBe(2);
  });

  test("a removal read queued before replacement activation observes the old hint", async () => {
    const gate = createDeferred();
    const state = { "windowState:10": { activeTabId: 1 } };
    let firstGet = true;
    const storage = {
      get: vi.fn(async (key) => {
        if (firstGet) {
          firstGet = false;
          await gate.promise;
        }
        return { [key]: state[key] };
      }),
      set: vi.fn(async (values) => Object.assign(state, values)),
      remove: vi.fn(async (key) => {
        delete state[key];
      }),
    };
    const store = createWindowControllerSessionStore({ storageSession: storage });

    const removalHint = store.readActiveTabHint(10);
    const replacementWrite = store.writeActiveTabHint(10, 2);
    gate.resolve();

    await expect(removalHint).resolves.toBe(1);
    await replacementWrite;
    expect(state["windowState:10"]).toEqual({ activeTabId: 2 });
  });

  test("window cleanup is serialized after earlier operations", async () => {
    const storage = createStorage();
    const store = createWindowControllerSessionStore({ storageSession: storage });

    const write = store.writeActiveTabHint(10, 2);
    const clear = store.clearWindow(10);
    await Promise.all([write, clear]);

    expect(storage.state["windowState:10"]).toBeUndefined();
  });
});

describe("anchor creation reservations", () => {
  test("activation delivered before the create callback resets the owned-tab streak", async () => {
    const storage = createStorage();
    const store = createWindowControllerSessionStore({ storageSession: storage });
    for (let i = 0; i < 5; i++) {
      const id = i + 20;
      expect(await store.reserveAnchorCreation(10, [id - 1])).toBe(true);
      await store.noteAnchorInteraction(10, id);
      await store.finishAnchorCreation(10, id);
      expect(storage.state["anchorCreation:10"]).toBeUndefined();
    }
  });

  test("documented unsuccessful drag-lock reservations do not exhaust the budget", async () => {
    const storage = createStorage();
    const store = createWindowControllerSessionStore({ storageSession: storage });
    for (let i = 0; i < 5; i++) {
      expect(await store.reserveAnchorCreation(10, [])).toBe(true);
      await store.cancelAnchorCreation(10);
    }
    expect(storage.state["anchorCreation:10"]).toBeUndefined();
  });

  test("cancelling a failed duplicate removal preserves normal subsequent user closure", async () => {
    const storage = createStorage();
    const store = createWindowControllerSessionStore({ storageSession: storage });
    expect(await store.reserveAnchorCreation(10, [])).toBe(true);
    await store.finishAnchorCreation(10, 20);
    expect(await store.markAnchorDuplicateRemoval(10, [21])).toBeNull();
    expect(await store.markAnchorDuplicateRemoval(10, [20])).toBe(20);
    await store.cancelAnchorDuplicateRemoval(10, 20);
    expect(await store.reserveAnchorCreation(10, [])).toBe(true);
    expect(storage.state["anchorCreation:10"].count).toBe(1);
  });

  test("a closed window clears creation state and cannot acquire a late reservation", async () => {
    const storage = createStorage();
    const store = createWindowControllerSessionStore({ storageSession: storage });
    expect(await store.reserveAnchorCreation(10, [])).toBe(true);
    await store.clearWindow(10);
    await store.finishAnchorCreation(10, 11);
    expect(storage.state["anchorCreation:10"]).toBeUndefined();
    expect(await store.reserveAnchorCreation(10, [])).toBe(false);
  });
});
