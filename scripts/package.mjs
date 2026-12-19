import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { zipSync } from "fflate";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");
const archive = path.join(root, "zeutab.zip");
const files = Object.create(null);

async function collect(relative) {
  const absolute = path.join(dist, relative);
  if (relative === "manifest.json") {
    files[relative] = new Uint8Array(await readFile(absolute));
    return;
  }
  const entries = await readdir(absolute, { withFileTypes: true });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, "en"))) {
    const child = path.posix.join(relative, entry.name);
    if (entry.isDirectory()) await collect(child);
    else if (entry.isFile()) files[child] = new Uint8Array(await readFile(path.join(dist, child)));
    else throw new Error(`Unexpected build entry: ${child}`);
  }
}

await rm(archive, { force: true });
await import("./build.mjs");
for (const entry of ["manifest.json", "src", "icons", "_locales", "ui"]) await collect(entry);
await writeFile(archive, zipSync(files, { level: 9, mtime: new Date(1980, 0, 1) }));
console.log(`Packaged ${Object.keys(files).length} files into zeutab.zip`);
