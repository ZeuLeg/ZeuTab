import { readFileSync } from "node:fs";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createDeferred } from "./support/deterministic-operations.js";

const locale = (name) =>
  JSON.parse(readFileSync(new URL(`../_locales/${name}/messages.json`, import.meta.url), "utf8"));
const messages = { en: locale("en"), tr: locale("tr") };
const html = readFileSync(new URL("../ui/consent.html", import.meta.url), "utf8");

class Element {
  dataset = {};
  textContent = "";
  hidden = false;
}

class Button extends Element {
  disabled = false;
  listeners = new Map();

  addEventListener(type, handler) {
    this.listeners.set(type, handler);
  }

  click() {
    if (!this.hidden && !this.disabled) this.listeners.get("click")?.();
  }
}

class Anchor extends Element {
  href = "https://zeutab.zeuleg.dev/privacy/";
}

async function flush() {
  for (let i = 0; i < 12; i++) await Promise.resolve();
}

async function mount({ language = "en", get, set = vi.fn(async () => {}), remove = vi.fn(async () => {}) }) {
  vi.resetModules();
  const elements = {
    privacy: new Anchor(),
    enable: new Button(),
    disable: new Button(),
    retry: new Button(),
    status: new Element(),
    error: new Element(),
  };
  const document = {
    documentElement: { lang: "en" },
    querySelectorAll: () => [],
    getElementById: (id) => elements[id],
  };
  const onChanged = vi.fn();
  const resolvedLocale = language === "tr" ? "tr" : "en";
  const strings = messages[resolvedLocale];
  vi.stubGlobal("document", document);
  vi.stubGlobal("HTMLElement", Element);
  vi.stubGlobal("HTMLAnchorElement", Anchor);
  vi.stubGlobal("HTMLButtonElement", Button);
  vi.stubGlobal("chrome", {
    i18n: {
      getUILanguage: () => language,
      getMessage: (key) => strings[key]?.message ?? "",
    },
    storage: { local: { get, set, remove }, onChanged: { addListener: onChanged } },
  });
  await import("../dist/src/consent-page.js");
  return { document, ...elements, onChanged, get, set, remove, strings };
}

afterEach(() => vi.unstubAllGlobals());

describe("consent page", () => {
  test("every localized DOM message exists in both locales", () => {
    const keys = [...html.matchAll(/data-message="([^"]+)"/g)].map((m) => m[1]);
    for (const key of keys) {
      expect(messages.en[key]?.message).toBeTruthy();
      expect(messages.tr[key]?.message).toBeTruthy();
    }
    expect(messages.en.consentLanguage.message).toBe("en");
    expect(messages.tr.consentLanguage.message).toBe("tr");
  });

  test.each([
    ["tr", "tr", "https://zeutab.zeuleg.dev/tr/privacy/"],
    ["en", "en", "https://zeutab.zeuleg.dev/privacy/"],
    ["de", "en", "https://zeutab.zeuleg.dev/privacy/"],
  ])("sets correct document language for %s (including fallback)", async (language, expected, href) => {
    const page = await mount({ language, get: vi.fn(async () => ({})) });
    await flush();
    expect(page.document.documentElement.lang).toBe(expected);
    expect(page.privacy.href).toBe(href);
    expect(page.status.textContent).toBe(page.strings.consentDisabled.message);
  });

  test("loading is explicit and both actions remain disabled until the read succeeds", async () => {
    const read = createDeferred();
    const page = await mount({ get: vi.fn(() => read.promise) });
    expect(page.status.textContent).toBe(page.strings.consentLoading.message);
    expect(page.enable.disabled).toBe(true);
    expect(page.disable.disabled).toBe(true);
    expect(page.error.hidden).toBe(true);
    expect(page.retry.hidden).toBe(true);
    read.resolve({ consentVersion: 1 });
    await flush();
    expect(page.status.textContent).toBe(page.strings.consentEnabled.message);
    expect(page.enable.disabled).toBe(true);
    expect(page.disable.disabled).toBe(false);
  });

  test("an unreadable setting is unknown instead of falsely off and retry recovers", async () => {
    const get = vi.fn().mockRejectedValueOnce(new Error("read failure")).mockResolvedValue({ consentVersion: 1 });
    const page = await mount({ get });
    await flush();
    expect(page.status.textContent).toBe(page.strings.consentUnknown.message);
    expect(page.retry.hidden).toBe(false);
    expect(page.error.hidden).toBe(false);
    expect(page.enable.disabled).toBe(true);
    expect(page.disable.disabled).toBe(true);
    page.enable.click();
    page.disable.click();
    expect(page.set).not.toHaveBeenCalled();
    expect(page.remove).not.toHaveBeenCalled();
    page.retry.click();
    await flush();
    expect(page.status.textContent).toBe(page.strings.consentEnabled.message);
    expect(page.retry.hidden).toBe(true);
    expect(page.error.hidden).toBe(true);
    expect(page.disable.disabled).toBe(false);
  });

  test("saving is explicit and prevents duplicate actions while storage is pending", async () => {
    const write = createDeferred();
    const get = vi.fn().mockResolvedValueOnce({}).mockResolvedValue({ consentVersion: 1 });
    const set = vi.fn(() => write.promise);
    const page = await mount({ get, set });
    await flush();
    page.enable.click();
    page.enable.click();
    page.disable.click();
    expect(page.status.textContent).toBe(page.strings.consentSaving.message);
    expect(page.enable.disabled).toBe(true);
    expect(page.disable.disabled).toBe(true);
    expect(set).toHaveBeenCalledTimes(1);
    expect(set).toHaveBeenCalledWith({ consentVersion: 1 });
    expect(page.remove).not.toHaveBeenCalled();
    write.resolve();
    await flush();
    expect(page.status.textContent).toBe(page.strings.consentEnabled.message);
    expect(page.disable.disabled).toBe(false);
  });

  test("a failed write requires verifying current consent before another action", async () => {
    const get = vi.fn().mockResolvedValueOnce({ consentVersion: 1 }).mockResolvedValue({});
    const remove = vi.fn(async () => { throw new Error("write failure"); });
    const page = await mount({ get, remove });
    await flush();
    page.disable.click();
    await flush();
    expect(page.status.textContent).toBe(page.strings.consentUnknown.message);
    expect(page.enable.disabled).toBe(true);
    expect(page.disable.disabled).toBe(true);
    expect(page.error.hidden).toBe(false);
    page.retry.click();
    await flush();
    expect(page.status.textContent).toBe(page.strings.consentDisabled.message);
    expect(page.enable.disabled).toBe(false);
    expect(page.disable.disabled).toBe(true);
    expect(remove).toHaveBeenCalledTimes(1);
  });

  test("a newer consent storage event wins over a stale read", async () => {
    const read = createDeferred();
    const page = await mount({ get: vi.fn(() => read.promise) });
    const [listener] = page.onChanged.mock.calls[0];
    listener({ consentVersion: { newValue: undefined } }, "local");
    read.resolve({ consentVersion: 1 });
    await flush();
    expect(page.status.textContent).toBe(page.strings.consentDisabled.message);
    expect(page.enable.disabled).toBe(false);
  });
});
