import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readJson = (relative) => JSON.parse(readFileSync(path.join(root, relative), "utf8"));
const readText = (relative) => readFileSync(path.join(root, relative), "utf8");

describe("privacy, manifest, locale, and disclosure invariants", () => {
  test("manifest stays minimal, MV3, and incognito-excluded", () => {
    const manifest = readJson("manifest.json");
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.incognito).toBe("not_allowed");
    expect(new Set(manifest.permissions)).toEqual(new Set(["tabs", "storage"]));
    for (const forbidden of [
      "host_permissions",
      "optional_permissions",
      "optional_host_permissions",
      "content_scripts",
      "externally_connectable",
      "web_accessible_resources",
    ]) {
      expect(Object.hasOwn(manifest, forbidden)).toBe(false);
    }
  });

  test("all locales have matching keys, valid limits, localized privacy URLs, and consent DOM strings", () => {
    const manifest = readJson("manifest.json");
    const html = readText("ui/consent.html");
    const consentKeys = [...html.matchAll(/data-message="([^"]+)"/gu)].map((match) => match[1]);
    const locales = readdirSync(path.join(root, "_locales"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();

    expect(locales).toEqual(["en", "tr"]);
    const enMessages = readJson("_locales/en/messages.json");
    const expectedKeys = Object.keys(enMessages).sort();
    const expectedPrivacyUrls = {
      en: "https://zeutab.zeuleg.dev/privacy/",
      tr: "https://zeutab.zeuleg.dev/tr/privacy/",
    };

    for (const locale of locales) {
      const messages = readJson(`_locales/${locale}/messages.json`);
      expect(Object.keys(messages).sort()).toEqual(expectedKeys);
      for (const [key, entry] of Object.entries(messages)) {
        expect(typeof entry?.message, `${locale}:${key}`).toBe("string");
        expect(entry.message.trim().length, `${locale}:${key}`).toBeGreaterThan(0);
      }
      for (const [field, maxLength] of [["name", 75], ["description", 132]]) {
        const match = /^__MSG_(.+)__$/u.exec(manifest[field] ?? "");
        expect(match).not.toBeNull();
        const message = messages[match[1]]?.message ?? "";
        expect(message.length, `${locale}:${field}`).toBeGreaterThan(0);
        expect(message.length, `${locale}:${field}`).toBeLessThanOrEqual(maxLength);
      }
      for (const key of consentKeys) {
        expect(messages[key]?.message?.trim().length, `${locale}:dom:${key}`).toBeGreaterThan(0);
      }
      expect(messages.consentLanguage.message).toBe(locale);
      expect(messages.consentPrivacyUrl.message).toBe(expectedPrivacyUrls[locale]);
    }
  });

  test("compiled runtime modules contain no network, remote-code, or sync-storage primitives", () => {
    const srcFiles = readdirSync(path.join(root, "dist/src"))
      .filter((name) => name.endsWith(".js"))
      .sort();
    expect(srcFiles.length).toBeGreaterThan(0);

    const forbidden = [
      ["fetch()", /\bfetch\s*\(/u],
      ["XMLHttpRequest", /\bXMLHttpRequest\b/u],
      ["WebSocket", /\bWebSocket\b/u],
      ["sendBeacon", /\bsendBeacon\b/u],
      ["eval()", /\beval\s*\(/u],
      ["new Function", /\bnew\s+Function\b/u],
      ["importScripts", /\bimportScripts\b/u],
      ["chrome.storage.sync", /chrome\.storage\.sync\b/u],
    ];
    for (const file of srcFiles) {
      const code = readText(`dist/src/${file}`);
      for (const [label, pattern] of forbidden) {
        expect(pattern.test(code), `${file} contains ${label}`).toBe(false);
      }
    }
  });

  test("storage keys match STORE.md and behavior-contract.md disclosures", () => {
    const consentSource = readText("src/consent.ts");
    const sessionSource = readText("src/window-controller-session.ts");
    const storeDoc = readText("STORE.md");
    const behaviorDoc = readText("docs/behavior-contract.md");
    const readmeEn = readText("README.md");
    const readmeTr = readText("README.tr.md");

    expect(consentSource).toMatch(/CONSENT_KEY\s*=\s*"consentVersion"/u);
    expect(consentSource).toMatch(/ONBOARDING_KEY\s*=\s*"onboardingShown"/u);
    expect(sessionSource).toMatch(/windowState:\$\{windowId\}/u);
    expect(sessionSource).toMatch(/anchorCreation:\$\{windowId\}/u);
    expect(storeDoc).toContain("windowState");
    expect(storeDoc).toContain("anchorCreation:");
    expect(storeDoc).toContain("consentVersion");
    expect(storeDoc).toContain("onboardingShown");
    expect(storeDoc).toContain("three consecutive automated creation attempts");
    expect(storeDoc).toContain("üç ardışık otomatik Yeni Sekme oluşturma girişiminden");
    expect(behaviorDoc).toContain("three consecutive attempts");
    expect(readmeEn).toMatch(/consecutive automated creation attempts/iu);
    expect(readmeTr).toMatch(/ardışık otomatik Yeni Sekme oluşturma girişimlerini/iu);
  });
});
