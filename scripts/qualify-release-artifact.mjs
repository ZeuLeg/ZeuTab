import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const archivePath = path.join(repoRoot, "zeutab.zip");
const productionRoots = ["manifest.json", "src", "icons", "_locales"];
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
  await new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--test", "--test-reporter=spec", "--test-force-exit", "e2e/zeutab.e2e.test.mjs"],
      {
        cwd: repoRoot,
        env: { ...process.env, ZEUTAB_EXTENSION_PATH: extensionPath },
        stdio: "inherit",
      }
    );
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`Packaged-artifact product E2E failed (${signal ?? code})`));
    });
  });
}

await assertFile(repoRoot, "zeutab.zip");
const { stdout: archiveStdout } = await execFileAsync("unzip", ["-Z1", archivePath], {
  cwd: repoRoot,
});
const archiveEntries = archiveStdout.split(/\r?\n/).filter(Boolean);
const archiveFiles = archiveEntries.filter((entry) => !entry.endsWith("/"));

const { stdout: expectedStdout } = await execFileAsync(
  "git",
  ["ls-tree", "-r", "--name-only", "HEAD", "--", ...productionRoots],
  { cwd: repoRoot }
);
const expectedFiles = expectedStdout.split(/\r?\n/).filter(Boolean);
assert.deepEqual(
  [...archiveFiles].sort(),
  [...expectedFiles].sort(),
  "release archive file set must exactly match the production paths tracked at HEAD"
);

assert.ok(archiveFiles.includes("manifest.json"), "release archive must contain manifest.json");
for (const entry of archiveEntries) {
  assert.ok(
    entry === "manifest.json" ||
      entry.startsWith("src/") ||
      entry.startsWith("icons/") ||
      entry.startsWith("_locales/"),
    `unexpected release entry: ${entry}`
  );
  assert.ok(!forbiddenPrefixes.some((prefix) => entry.startsWith(prefix)), `forbidden release entry: ${entry}`);
  assert.ok(!legacyRuntimeFiles.has(entry), `removed legacy runtime shipped: ${entry}`);
}

const extractRoot = await mkdtemp(path.join(os.tmpdir(), "zeutab-release-artifact-"));
try {
  await execFileAsync("unzip", ["-q", archivePath, "-d", extractRoot]);

  for (const relativePath of archiveFiles) {
    const extracted = await readFile(path.join(extractRoot, relativePath));
    const { stdout: committed } = await execFileAsync("git", ["show", `HEAD:${relativePath}`], {
      cwd: repoRoot,
      encoding: "buffer",
      maxBuffer: 10 * 1024 * 1024,
    });
    assert.deepEqual(extracted, committed, `packaged ${relativePath} must match HEAD exactly`);
  }

  const manifest = JSON.parse(await readFile(path.join(extractRoot, "manifest.json"), "utf8"));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.background?.type, "module");
  assert.equal(typeof manifest.background?.service_worker, "string");
  assert.deepEqual(new Set(manifest.permissions ?? []), new Set(["tabs", "storage"]));
  assert.equal(typeof manifest.default_locale, "string");

  await assertFile(extractRoot, manifest.background.service_worker);
  for (const iconPath of Object.values(manifest.icons ?? {})) await assertFile(extractRoot, iconPath);
  await assertFile(extractRoot, `_locales/${manifest.default_locale}/messages.json`);

  const defaultMessages = JSON.parse(
    await readFile(path.join(extractRoot, `_locales/${manifest.default_locale}/messages.json`), "utf8")
  );
  for (const field of ["name", "description"]) {
    const value = manifest[field];
    const match = /^__MSG_(.+)__$/u.exec(value ?? "");
    assert.ok(match, `manifest ${field} must use a locale message reference`);
    assert.ok(defaultMessages[match[1]]?.message, `missing default-locale message: ${match[1]}`);
  }

  const runtimeFiles = await collectRuntimeImports(extractRoot, manifest.background.service_worker);
  assert.ok(runtimeFiles.has("src/background.js"), "runtime import closure must start at src/background.js");

  console.log(
    `Validated ${archiveFiles.length} packaged files against HEAD and ${runtimeFiles.size} runtime modules.`
  );
  console.log(`Packaged extension root: ${extractRoot}`);
  await runProductE2E(extractRoot);
} finally {
  await rm(extractRoot, { recursive: true, force: true });
}
