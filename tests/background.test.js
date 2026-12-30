import { afterEach, describe, expect, test, vi } from "vitest";
import { createDeferred } from "./support/deterministic-operations.js";

function createEvent() {
  const listeners = [];
  return {
    addListener: vi.fn((fn, ...args) => {
      listeners.push({ fn, args });
    }),
    listeners,
    emit(...args) {
      for (const listener of listeners) listener.fn(...args);
    },
  };
}

async function flush(turns = 16) {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
}

async function loadBackground({
  localData = {},
  loadDeferred = null,
  setBadgeTextImpl = vi.fn(async () => {}),
  openOptionsPageImpl = vi.fn(async () => {}),
  localGetImpl = null,
  localSetImpl = vi.fn(async () => {}),
  getAllImpl = vi.fn(async () => []),
} = {}) {
  vi.resetModules();

  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const tabs = {
    onRemoved: createEvent(),
    onUpdated: createEvent(),
    onCreated: createEvent(),
    onReplaced: createEvent(),
    onMoved: createEvent(),
    onDetached: createEvent(),
    onAttached: createEvent(),
    onActivated: createEvent(),
    create: vi.fn(async () => ({})),
    move: vi.fn(async () => ({})),
    remove: vi.fn(async () => {}),
    update: vi.fn(async () => ({})),
    get: vi.fn(async () => ({})),
  };
  const windows = {
    onCreated: createEvent(),
    onRemoved: createEvent(),
    getAll: getAllImpl,
    get: vi.fn(async () => ({})),
  };
  const storage = {
    local: {
      get: localGetImpl ?? vi.fn(() => (loadDeferred ? loadDeferred.promise : Promise.resolve({ ...localData }))),
      set: localSetImpl,
    },
    session: {
      get: vi.fn(async () => ({})),
      set: vi.fn(async () => {}),
      remove: vi.fn(async () => {}),
      clear: vi.fn(async () => {}),
    },
    onChanged: createEvent(),
  };
  const runtime = {
    onStartup: createEvent(),
    onInstalled: createEvent(),
    openOptionsPage: openOptionsPageImpl,
  };
  const action = {
    onClicked: createEvent(),
    setBadgeBackgroundColor: vi.fn(async () => {}),
    setBadgeText: setBadgeTextImpl,
    setTitle: vi.fn(async () => {}),
  };
  const i18n = {
    getMessage: vi.fn((key) => ({ actionEnabled: "ZeuTab is active.", actionDisabled: "ZeuTab is off." }[key] ?? "")),
  };

  vi.stubGlobal("chrome", { tabs, windows, storage, runtime, action, i18n });
  await import("../dist/src/background.js");
  return { tabs, windows, storage, runtime, action, i18n, warn };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("background.js entry point", () => {
  test("registers all MV3 listeners synchronously before consent storage resolves", async () => {
    const loadDeferred = createDeferred();
    const env = await loadBackground({ loadDeferred });

    for (const event of [
      env.tabs.onRemoved,
      env.tabs.onUpdated,
      env.tabs.onCreated,
      env.tabs.onReplaced,
      env.tabs.onMoved,
      env.tabs.onDetached,
      env.tabs.onAttached,
      env.tabs.onActivated,
      env.windows.onRemoved,
      env.storage.onChanged,
      env.runtime.onStartup,
      env.runtime.onInstalled,
      env.action.onClicked,
    ]) {
      expect(event.addListener).toHaveBeenCalledTimes(1);
    }
    expect(env.windows.onCreated.addListener).toHaveBeenCalledTimes(1);
    expect(env.windows.onCreated.listeners[0].args).toEqual([{ windowTypes: ["normal"] }]);

    loadDeferred.resolve({});
    await flush();
  });

  test("stays fail-closed before and without consent", async () => {
    const env = await loadBackground({ localData: {} });
    await flush();

    env.tabs.onCreated.emit({ id: 1, windowId: 10, url: "https://example.com" });
    env.tabs.onUpdated.emit(1, { status: "complete" }, { id: 1, windowId: 10, url: "https://example.com" });
    env.tabs.onActivated.emit({ tabId: 1, windowId: 10 });
    env.tabs.onRemoved.emit(1, { windowId: 10, isWindowClosing: false });
    env.windows.onCreated.emit({ id: 10, type: "normal" });
    env.runtime.onStartup.emit();
    await flush();

    expect(env.windows.getAll).not.toHaveBeenCalled();
    expect(env.windows.get).not.toHaveBeenCalled();
    expect(env.tabs.create).not.toHaveBeenCalled();
    expect(env.tabs.move).not.toHaveBeenCalled();
    expect(env.tabs.remove).not.toHaveBeenCalled();
    expect(env.tabs.update).not.toHaveBeenCalled();
    expect(env.action.setBadgeBackgroundColor).toHaveBeenCalledWith({ color: "#64748b" });
    expect(env.action.setBadgeText).toHaveBeenCalledWith({ text: "OFF" });
    expect(env.action.setTitle).toHaveBeenCalledWith({ title: "ZeuTab is off." });
  });

  test("serializes toolbar badge and title updates across rapid consent flips and logs rejections without blocking", async () => {
    const firstBadge = createDeferred();
    const setBadgeTextImpl = vi
      .fn()
      .mockImplementationOnce(() => firstBadge.promise)
      .mockRejectedValueOnce(new Error("transient action failure"))
      .mockResolvedValue(undefined);

    const env = await loadBackground({ localData: { consentVersion: 1 }, setBadgeTextImpl });
    await flush();

    expect(setBadgeTextImpl).toHaveBeenCalledTimes(1);
    expect(setBadgeTextImpl).toHaveBeenNthCalledWith(1, { text: "" });

    // Trigger revocation then re-enable while the first Chrome action call is pending.
    env.storage.onChanged.emit({ consentVersion: { newValue: undefined } }, "local");
    env.storage.onChanged.emit({ consentVersion: { newValue: 1 } }, "local");
    await flush();
    expect(setBadgeTextImpl).toHaveBeenCalledTimes(1);

    firstBadge.resolve();
    await flush(32);

    expect(setBadgeTextImpl.mock.calls).toEqual([
      [{ text: "" }],
      [{ text: "OFF" }],
      [{ text: "" }],
    ]);
    expect(env.action.setTitle.mock.calls).toEqual([
      [{ title: "ZeuTab is active." }],
      [{ title: "ZeuTab is off." }],
      [{ title: "ZeuTab is active." }],
    ]);
    expect(env.warn).toHaveBeenCalledWith("ZeuTab action status operation failed");
  });

  test("onInstalled opens consent settings on install or legacy update and ignores chrome_update", async () => {
    const installEnv = await loadBackground({
      localData: {},
      localGetImpl: vi.fn(async () => ({})),
    });
    installEnv.runtime.onInstalled.emit({ reason: "install" });
    await flush();
    expect(installEnv.runtime.openOptionsPage).toHaveBeenCalledTimes(1);
    expect(installEnv.storage.local.set).toHaveBeenCalledWith({ onboardingShown: true });

    const legacyUpdateEnv = await loadBackground({
      localData: {},
      localGetImpl: vi.fn(async () => ({})),
    });
    legacyUpdateEnv.runtime.onInstalled.emit({ reason: "update" });
    await flush();
    expect(legacyUpdateEnv.runtime.openOptionsPage).toHaveBeenCalledTimes(1);
    expect(legacyUpdateEnv.storage.local.set).toHaveBeenCalledWith({ onboardingShown: true });

    const consentedUpdateEnv = await loadBackground({
      localData: { consentVersion: 1, onboardingShown: true },
      localGetImpl: vi.fn(async () => ({ consentVersion: 1, onboardingShown: true })),
    });
    consentedUpdateEnv.runtime.onInstalled.emit({ reason: "update" });
    await flush();
    expect(consentedUpdateEnv.runtime.openOptionsPage).not.toHaveBeenCalled();

    const chromeUpdateEnv = await loadBackground({
      localData: {},
      localGetImpl: vi.fn(async () => ({})),
    });
    chromeUpdateEnv.runtime.onInstalled.emit({ reason: "chrome_update" });
    await flush();
    expect(chromeUpdateEnv.runtime.openOptionsPage).not.toHaveBeenCalled();
  });

  test("documents current CONSENT_VERSION mismatch behavior on update when onboardingShown is already true", async () => {
    // Models a future CONSENT_VERSION bump where a previously onboarded user
    // still holds an older version while onboardingShown === true.
    // Current behavior stays fail-closed (OFF) without automatically reopening options.
    const env = await loadBackground({
      localData: { consentVersion: 0, onboardingShown: true },
      localGetImpl: vi.fn(async () => ({ consentVersion: 0, onboardingShown: true })),
    });
    env.runtime.onInstalled.emit({ reason: "update" });
    await flush();

    expect(env.runtime.openOptionsPage).not.toHaveBeenCalled();
    expect(env.windows.getAll).not.toHaveBeenCalled();
    expect(env.action.setBadgeText).toHaveBeenCalledWith({ text: "OFF" });
    expect(env.action.setTitle).toHaveBeenCalledWith({ title: "ZeuTab is off." });
  });

  test("logs warnings cleanly when onInstalled or action.onClicked fails", async () => {
    const installFailEnv = await loadBackground({
      localData: {},
      localGetImpl: vi.fn(async () => {
        throw new Error("storage failure");
      }),
    });
    installFailEnv.runtime.onInstalled.emit({ reason: "install" });
    await flush();
    expect(installFailEnv.warn).toHaveBeenCalledWith("ZeuTab could not open consent settings");

    const clickEnv = await loadBackground({ localData: {} });
    clickEnv.action.onClicked.emit();
    await flush();
    expect(clickEnv.runtime.openOptionsPage).toHaveBeenCalledTimes(1);

    const clickFailEnv = await loadBackground({
      localData: {},
      openOptionsPageImpl: vi.fn(async () => {
        throw new Error("ui failure");
      }),
    });
    clickFailEnv.action.onClicked.emit();
    await flush();
    expect(clickFailEnv.warn).toHaveBeenCalledWith("ZeuTab could not open consent settings");
  });

  test("consented runtime.onStartup triggers normal-window bootstrap", async () => {
    const getAllImpl = vi.fn(async () => []);
    const env = await loadBackground({ localData: { consentVersion: 1 }, getAllImpl });
    await flush();

    expect(getAllImpl).toHaveBeenCalledWith({ populate: true, windowTypes: ["normal"] });
    getAllImpl.mockClear();
    env.runtime.onStartup.emit();
    await flush();
    // Bootstrap within the same worker lifetime coalesces once already completed.
    expect(env.windows.getAll).not.toHaveBeenCalled();
    expect(env.action.setBadgeText).toHaveBeenCalledWith({ text: "" });
  });
});
