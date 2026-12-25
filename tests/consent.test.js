import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test, vi } from "vitest";
import { CONSENT_VERSION, createConsentGate } from "../dist/src/consent.js";
import { createDeferred } from "./support/deterministic-operations.js";
import { createChromeAdapter } from "../dist/src/chrome-adapter.js";
import { createWindowControllerSessionStore } from "../dist/src/window-controller-session.js";

const flush = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

function setup(load, clearSession = vi.fn(async () => {}), stop = vi.fn(async () => {})) {
  const started = [];
  const start = vi.fn((isActive) => {
    const runtime = { isActive };
    started.push(runtime);
    return { runtime, stop };
  });
  const onError = vi.fn();
  const gate = createConsentGate({ load, start, clearSession, onError });
  return { gate, started, start, stop, onError, clearSession };
}

describe("consent lifecycle", () => {
  test.each([undefined, null, true, "1", 0, 2])("blocks startup and all events for invalid consent %s", async (value) => {
    const read = createDeferred();
    const { gate, start, clearSession } = setup(() => read.promise);
    const event = vi.fn();
    const init = gate.initialize();
    gate.route(event);
    read.resolve(value);
    await init;
    gate.route(event);
    await flush();
    expect(start).not.toHaveBeenCalled();
    expect(event).not.toHaveBeenCalled();
    expect(clearSession).toHaveBeenCalledTimes(1);
  });

  test("queues cold-wake events until stored consent is confirmed", async () => {
    const read = createDeferred();
    const { gate, start } = setup(() => read.promise);
    const event = vi.fn();
    const init = gate.initialize();
    gate.route(event);
    expect(event).not.toHaveBeenCalled();
    read.resolve(CONSENT_VERSION);
    await init;
    await flush();
    expect(start).toHaveBeenCalledTimes(1);
    expect(event).toHaveBeenCalledTimes(1);
    expect(event.mock.calls[0][0].isActive()).toBe(true);
  });

  test("fails closed when consent storage cannot be read", async () => {
    const { gate, start, onError } = setup(async () => { throw new Error("read failed"); });
    await gate.initialize();
    expect(start).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
  });

  test("a stale startup read cannot resurrect revoked consent", async () => {
    const read = createDeferred();
    const { gate, start } = setup(() => read.promise);
    const init = gate.initialize();
    gate.change(undefined);
    read.resolve(CONSENT_VERSION);
    await init;
    await flush();
    expect(start).not.toHaveBeenCalled();
  });

  test("revokes old generation immediately and drains before a new activation", async () => {
    const stopped = createDeferred();
    const stop = vi.fn(() => stopped.promise);
    const clearSession = vi.fn(async () => {});
    const { gate, start, started } = setup(async () => CONSENT_VERSION, clearSession, stop);
    await gate.initialize();
    gate.change(undefined);
    expect(started[0].isActive()).toBe(false);
    const ignored = vi.fn();
    gate.route(ignored);
    gate.change(CONSENT_VERSION);
    await flush();
    expect(start).toHaveBeenCalledTimes(1);
    expect(clearSession).not.toHaveBeenCalled();
    stopped.resolve();
    await flush();
    expect(clearSession).toHaveBeenCalledTimes(1);
    expect(started[0].isActive()).toBe(false);
    expect(started[1].isActive()).toBe(true);
    expect(ignored).not.toHaveBeenCalled();
  });
});

describe("consent boundary at browser API", () => {
  test("invalidation during a populated window read prevents follow-on mutation", async () => {
    let active = true;
    const read = createDeferred();
    const chromeApi = {
      windows: { get: vi.fn(() => read.promise) },
      tabs: { create: vi.fn(), get: vi.fn(), remove: vi.fn(), update: vi.fn(), move: vi.fn() },
    };
    const adapter = createChromeAdapter({ chromeApi, isActive: () => active });
    const pending = adapter.createRightmostAnchor(5);
    await flush();
    expect(chromeApi.windows.get).toHaveBeenCalled();
    active = false;
    read.resolve({ id: 5, type: "normal", tabs: [] });
    expect((await pending).kind).not.toBe("success");
    for (const method of Object.values(chromeApi.tabs)) expect(method).not.toHaveBeenCalled();
    const calls = chromeApi.windows.get.mock.calls.length;
    expect((await adapter.readWindowSnapshot(5)).kind).not.toBe("success");
    expect(chromeApi.windows.get).toHaveBeenCalledTimes(calls);
  });

  test("an unreadable creation budget fails closed without creating a tab", async () => {
    const chromeApi = {
      windows: { get: vi.fn(async () => ({ id: 5, type: "normal", tabs: [] })) },
      tabs: { create: vi.fn(), get: vi.fn(), remove: vi.fn(), update: vi.fn(), move: vi.fn() },
    };
    const storageSession = { get: vi.fn(async () => { throw Error("unreadable"); }), set: vi.fn(), remove: vi.fn() };
    const sessionStore = createWindowControllerSessionStore({ storageSession });
    const adapter = createChromeAdapter({ chromeApi, sessionStore });
    expect((await adapter.createRightmostAnchor(5)).kind).not.toBe("success");
    expect(chromeApi.tabs.create).not.toHaveBeenCalled();
  });

  test("invalidation during session seeding prevents a later write", async () => {
    let active = true;
    const read = createDeferred();
    const storageSession = { get: vi.fn(() => read.promise), set: vi.fn(), remove: vi.fn() };
    const store = createWindowControllerSessionStore({ storageSession, isActive: () => active });
    const pending = store.seedActiveTabHint(5, 7);
    const rejected = expect(pending).rejects.toThrow("inactive");
    await flush();
    expect(storageSession.get).toHaveBeenCalledTimes(1);
    active = false;
    read.resolve({});
    await rejected;
    await store.drain();
    expect(storageSession.set).not.toHaveBeenCalled();
  });
});

describe("consent locale messages", () => {
  test("en and tr locales share identical keys and localized privacy URLs", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const loadLocale = (locale) =>
      JSON.parse(readFileSync(path.join(root, "_locales", locale, "messages.json"), "utf8"));
    const en = loadLocale("en");
    const tr = loadLocale("tr");

    expect(Object.keys(tr).sort()).toEqual(Object.keys(en).sort());
    expect(en.consentPrivacyUrl?.message).toBe("https://zeutab.zeuleg.dev/privacy/");
    expect(tr.consentPrivacyUrl?.message).toBe("https://zeutab.zeuleg.dev/tr/privacy/");
  });
});
