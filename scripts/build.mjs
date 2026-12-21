import { spawnSync } from "node:child_process";
import { cp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");
const require = createRequire(import.meta.url);

// Never reuse old code/assets after a failed or partial compilation.
await rm(dist, { recursive: true, force: true });
// Compile the service worker and the extension page against their own globals.
// Both emit native ES modules; shared code uses the same compiler settings.
for (const config of ["tsconfig.json", "tsconfig.ui.json"]) {
  const result = spawnSync(process.execPath, [
    require.resolve("typescript/bin/tsc"),
    "--project", path.join(root, config),
  ], { cwd: root, stdio: "inherit" });
  if (result.error || result.status !== 0) {
    await rm(dist, { recursive: true, force: true });
    throw result.error ?? new Error(`TypeScript build failed (${config})`);
  }
}
for (const entry of ["manifest.json", "icons", "_locales", "ui"]) {
  await cp(path.join(root, entry), path.join(dist, entry), { recursive: true });
}
