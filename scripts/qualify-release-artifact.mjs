import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { unzipSync } from "fflate";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const archivePath = path.join(repoRoot, "zeutab.zip");
const forbiddenPrefixes = [
  ".git/",
  ".github/",
  "docs/",
  "e2e/",
  "scripts/",
  "tests/",
  "node_modules/",
];
const legacyRuntimeFiles = new Set([
  "src/active-state.js",
  "src/anchor-creation.js",
  "src/debouncer.js",
  "src/focus-barrier.js",
  "src/lifecycle.js",
  "src/listeners.js",
  "src/locks.js",
  "src/sync.js",
]);

async function assertFile(root, relativePath) {
  const info = await stat(path.join(root, relativePath));
  assert.ok(info.isFile(), `${relativePath} must be a file`);
}

async function collectRuntimeImports(root, entry) {
  const visited = new Set();
  const visit = async (relativePath) => {
    if (visited.has(relativePath)) return;
    visited.add(relativePath);
    const source = await readFile(path.join(root, relativePath), "utf8");
    const importPattern = /(?:import|export)\s+(?:[^"']*?\s+from\s+)?["'](\.[^"']+)["']/g;
    for (const match of source.matchAll(importPattern)) {
      const imported = path.posix.normalize(path.posix.join(path.posix.dirname(relativePath), match[1]));
      await assertFile(root, imported);
      await visit(imported);
    }
  };
  await visit(entry);
  return visited;
}

async function runProductE2E(extensionPath) {
  const resolved = path.resolve(extensionPath);
  const distPath = path.resolve(repoRoot, "dist");
  const tempRoot = path.resolve(os.tmpdir());
  assert.notEqual(resolved, distPath, "Packaged-artifact E2E must not load repository dist/");
  assert.ok(resolved.startsWith(tempRoot + path.sep), "Packaged-artifact E2E must load from an isolated temp directory");
  const requiredMarkers = [
    `[product-e2e] extensionPath=${resolved}`,
    `[anchor-creation-guard] extensionPath=${resolved}`,
    `[session-restore-guard] extensionPath=${resolved}`,
  ];
  let stdout = "";
  await new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        "--test",
        "--test-reporter=spec",
        "--test-force-exit",
        "e2e/zeutab.e2e.test.mjs",
        "e2e/anchor-creation-guard.e2e.test.mjs",
        "e2e/session-restore-guard.e2e.test.mjs",
      ],
      {
        cwd: repoRoot,
        env: { ...process.env, ZEUTAB_EXTENSION_PATH: resolved },
        stdio: ["ignore", "pipe", "inherit"],
      }
    );
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      process.stdout.write(chunk);
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`Packaged-artifact product E2E failed (${signal ?? code})`));
    });
  });
  for (const marker of requiredMarkers) {
    assert.ok(
      stdout.includes(marker),
      `Packaged-artifact E2E output did not confirm extracted archive path: ${marker}`
    );
  }
}

async function listFiles(root, relative) {
  const entries = await readdir(path.join(root, relative), { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const child = path.posix.join(relative, entry.name);
    if (entry.isDirectory()) files.push(...await listFiles(root, child));
    else if (entry.isFile()) files.push(child);
    else throw new Error(`Unexpected source entry: ${child}`);
  }
  return files;
}

await assertFile(repoRoot, "zeutab.zip");
const contents = unzipSync(new Uint8Array(await readFile(archivePath)));
const archiveEntries = Object.keys(contents);
const archiveFiles = archiveEntries.filter((entry) => !entry.endsWith("/"));
const sourceFiles = await listFiles(repoRoot, "src");
assert.ok(sourceFiles.every((file) => file.endsWith(".ts") && !file.endsWith(".d.ts")),
  "production source must contain only TypeScript runtime modules");
const expectedFiles = [
  "manifest.json",
  ...sourceFiles.map((file) => file.replace(/\.ts$/u, ".js")),
  ...await listFiles(repoRoot, "icons"),
  ...await listFiles(repoRoot, "_locales"),
  ...await listFiles(repoRoot, "ui"),
];
assert.deepEqual(
  [...archiveFiles].sort(), [...expectedFiles].sort(),
  "archive must contain exactly the compiled runtime and source assets"
);
assert.equal(archiveEntries.length, archiveFiles.length, "unexpected directory entries");

assert.ok(archiveFiles.includes("manifest.json"), "release archive must contain manifest.json");
for (const entry of archiveEntries) {
  assert.ok(
    entry === "manifest.json" ||
      entry.startsWith("src/") ||
      entry.startsWith("icons/") ||
      entry.startsWith("_locales/") ||
      entry.startsWith("ui/"),
    `unexpected release entry: ${entry}`
  );
  assert.ok(!forbiddenPrefixes.some((prefix) => entry.startsWith(prefix)), `forbidden release entry: ${entry}`);
  assert.ok(!legacyRuntimeFiles.has(entry), `removed legacy runtime shipped: ${entry}`);
}

const extractRoot = await mkdtemp(path.join(os.tmpdir(), "zeutab-release-artifact-"));
try {
  for (const relativePath of archiveFiles) {
    const extractedPath = path.join(extractRoot, relativePath);
    const expectedRoot = relativePath.startsWith("src/") ? path.join(repoRoot, "dist") : repoRoot;
    const expected = await readFile(path.join(expectedRoot, relativePath));
    const packaged = Buffer.from(contents[relativePath]);
    assert.deepEqual(packaged, expected, `packaged ${relativePath} must match the current build or source asset exactly`);
    await mkdir(path.dirname(extractedPath), { recursive: true });
    await writeFile(extractedPath, packaged);
  }

  const manifest = JSON.parse(await readFile(path.join(extractRoot, "manifest.json"), "utf8"));
  const packageMetadata = JSON.parse(await readFile(path.join(repoRoot, "package.json"), "utf8"));
  const lockMetadata = JSON.parse(await readFile(path.join(repoRoot, "package-lock.json"), "utf8"));
  assert.match(manifest.version, /^(0|[1-9]\d*)(\.(0|[1-9]\d*)){1,3}$/u);
  assert.ok(manifest.version.split(".").every(part => Number(part) <= 65535), "manifest version components must fit Chrome's limit");
  assert.ok(manifest.version.split(".").some(part => Number(part) !== 0), "Chrome version cannot be all zero");
  assert.equal(manifest.version, packageMetadata.version, "package.json and packaged manifest versions must match");
  assert.equal(manifest.version, lockMetadata.version, "lockfile version must match");
  assert.equal(manifest.version, lockMetadata.packages?.[""]?.version, "root lockfile package version must match");
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.incognito, "not_allowed", "incognito access must be explicitly prohibited");
  assert.match(manifest.minimum_chrome_version, /^[1-9]\d*$/u);
  assert.ok(Number(manifest.minimum_chrome_version) >= 102, "storage.session requires Chrome 102+");
  assert.equal(manifest.background?.type, "module");
  assert.equal(typeof manifest.background?.service_worker, "string");
  assert.deepEqual(new Set(manifest.permissions ?? []), new Set(["tabs", "storage"]));
  for (const forbiddenKey of [
    "host_permissions",
    "optional_permissions",
    "optional_host_permissions",
    "content_scripts",
    "externally_connectable",
    "web_accessible_resources",
  ]) {
    assert.equal(Object.hasOwn(manifest, forbiddenKey), false, `forbidden manifest key: ${forbiddenKey}`);
  }
  assert.equal(typeof manifest.default_locale, "string");

  await assertFile(extractRoot, manifest.background.service_worker);
  assert.equal(manifest.options_ui?.page, "ui/consent.html");
  await assertFile(extractRoot, manifest.options_ui.page);

  const consentHtml = await readFile(path.join(extractRoot, manifest.options_ui.page), "utf8");
  for (const assetRef of [
    ...consentHtml.matchAll(/(?:href|src)="([^"]+)"/gu),
  ].map((match) => match[1])) {
    if (/^https?:\/\//u.test(assetRef)) continue;
    const resolvedAsset = path.posix.normalize(
      path.posix.join(path.posix.dirname(manifest.options_ui.page), assetRef)
    );
    await assertFile(extractRoot, resolvedAsset);
  }
  const consentMessageKeys = [...consentHtml.matchAll(/data-message="([^"]+)"/gu)].map((match) => match[1]);
  assert.ok(consentMessageKeys.length > 0, "consent page must declare localized message keys");

  const workerRuntimeFiles = await collectRuntimeImports(extractRoot, manifest.background.service_worker);
  assert.ok(workerRuntimeFiles.has("src/background.js"), "runtime import closure must start at src/background.js");
  const consentRuntimeFiles = await collectRuntimeImports(extractRoot, "src/consent-page.js");
  const reachableRuntimeFiles = new Set([...workerRuntimeFiles, ...consentRuntimeFiles]);
  const packagedRuntimeFiles = archiveFiles.filter((file) => file.startsWith("src/") && file.endsWith(".js"));
  assert.deepEqual(
    [...reachableRuntimeFiles].sort(),
    [...packagedRuntimeFiles].sort(),
    "every packaged src/*.js module must be reachable from background.js or consent-page.js"
  );

  for (const iconPath of Object.values(manifest.icons ?? {})) await assertFile(extractRoot, iconPath);

  const localeEntries = await readdir(path.join(extractRoot, "_locales"), { withFileTypes: true });
  const locales = localeEntries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  assert.ok(locales.includes("en") && locales.includes("tr"), "packaged locales must include en and tr");
  assert.ok(locales.includes(manifest.default_locale), "packaged locales must include default_locale");

  const localeMessages = new Map();
  for (const locale of locales) {
    const localePath = `_locales/${locale}/messages.json`;
    await assertFile(extractRoot, localePath);
    const parsed = JSON.parse(await readFile(path.join(extractRoot, localePath), "utf8"));
    assert.ok(parsed && typeof parsed === "object" && !Array.isArray(parsed), `${localePath} must be an object`);
    for (const [key, entry] of Object.entries(parsed)) {
      assert.equal(typeof entry?.message, "string", `${localePath} key ${key} must have a string message`);
      assert.ok(entry.message.trim().length > 0, `${localePath} key ${key} message must be non-empty`);
    }
    localeMessages.set(locale, parsed);
  }

  const defaultMessages = localeMessages.get(manifest.default_locale);
  const defaultKeys = Object.keys(defaultMessages).sort();
  const expectedPrivacyUrls = {
    en: "https://zeutab.zeuleg.dev/privacy/",
    tr: "https://zeutab.zeuleg.dev/tr/privacy/",
  };
  for (const locale of locales) {
    const parsed = localeMessages.get(locale);
    assert.deepEqual(
      Object.keys(parsed).sort(),
      defaultKeys,
      `locale ${locale} message keys must match ${manifest.default_locale}`
    );
    for (const [field, maxLength] of [["name", 75], ["description", 132]]) {
      const value = manifest[field];
      const match = /^__MSG_(.+)__$/u.exec(value ?? "");
      assert.ok(match, `manifest ${field} must use a locale message reference`);
      const localized = parsed[match[1]]?.message;
      assert.ok(localized, `missing ${locale} message: ${match[1]}`);
      assert.ok(
        localized.length <= maxLength,
        `${locale} manifest ${field} exceeds ${maxLength} chars (${localized.length})`
      );
    }
    for (const key of consentMessageKeys) {
      assert.ok(parsed[key]?.message?.trim(), `missing ${locale} consent DOM message: ${key}`);
    }
    assert.equal(parsed.consentLanguage?.message, locale, `${locale} consentLanguage must match locale`);
    if (Object.hasOwn(expectedPrivacyUrls, locale)) {
      assert.equal(
        parsed.consentPrivacyUrl?.message,
        expectedPrivacyUrls[locale],
        `${locale} consentPrivacyUrl must match the localized privacy page`
      );
    }
  }

  const forbiddenCodePatterns = [
    ["fetch()", /\bfetch\s*\(/u],
    ["XMLHttpRequest", /\bXMLHttpRequest\b/u],
    ["WebSocket", /\bWebSocket\b/u],
    ["sendBeacon", /\bsendBeacon\b/u],
    ["eval()", /\beval\s*\(/u],
    ["new Function", /\bnew\s+Function\b/u],
    ["importScripts", /\bimportScripts\b/u],
    ["chrome.storage.sync", /chrome\.storage\.sync\b/u],
  ];
  for (const runtimeFile of packagedRuntimeFiles) {
    const code = await readFile(path.join(extractRoot, runtimeFile), "utf8");
    for (const [label, pattern] of forbiddenCodePatterns) {
      assert.equal(pattern.test(code), false, `forbidden privacy/security primitive (${label}) in ${runtimeFile}`);
    }
  }

  const consentCode = await readFile(path.join(extractRoot, "src/consent.js"), "utf8");
  assert.match(consentCode, /CONSENT_KEY\s*=\s*"consentVersion"/u);
  assert.match(consentCode, /ONBOARDING_KEY\s*=\s*"onboardingShown"/u);
  const sessionCode = await readFile(path.join(extractRoot, "src/window-controller-session.js"), "utf8");
  assert.match(sessionCode, /windowState:\$\{windowId\}/u);
  assert.match(sessionCode, /anchorCreation:\$\{windowId\}/u);

  const storeDoc = await readFile(path.join(repoRoot, "STORE.md"), "utf8");
  const behaviorDoc = await readFile(path.join(repoRoot, "docs/behavior-contract.md"), "utf8");
  assert.match(storeDoc, /anchorCreation:/u, "STORE.md must document anchorCreation session storage");
  assert.match(
    storeDoc,
    /three consecutive automated creation attempts/u,
    "STORE.md EN draft must describe consecutive automated creation attempts"
  );
  assert.match(
    storeDoc,
    /üç ardışık otomatik Yeni Sekme oluşturma girişiminden/u,
    "STORE.md TR table must describe consecutive automated creation attempts"
  );
  assert.match(behaviorDoc, /three consecutive attempts/u, "behavior-contract.md must document creation safety limit");

  console.log(
    `Validated ${archiveFiles.length} packaged files, ${locales.length} locales (${locales.join(", ")}), ${reachableRuntimeFiles.size} reachable runtime modules, and privacy invariants.`
  );
  console.log(`Packaged extension root: ${extractRoot}`);
  if (!process.argv.includes("--static-only")) {
    if (process.argv.includes("--verify-without-dist")) {
      const distPath = path.resolve(repoRoot, "dist");
      await rm(distPath, { recursive: true, force: true });
      assert.equal(existsSync(distPath), false, "dist/ must be absent before archive-only E2E verification");
      console.log("Removed dist/ before packaged E2E to prove archive-only execution.");
    }
    await runProductE2E(extractRoot);
  }
} finally {
  await rm(extractRoot, { recursive: true, force: true });
}
