import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";

const manifest = JSON.parse(await readFile(new URL("../manifest.json", import.meta.url), "utf8"));
const minimum = manifest.minimum_chrome_version;
assert.match(minimum, /^[1-9]\d*$/u, "minimum_chrome_version must be a major milestone");
assert.ok(Number(minimum) >= 102, "storage.session requires at least Chrome 102");

const binary = process.env.CHROME_PATH || "google-chrome";
const actual = execFileSync(binary, ["--version"], { encoding: "utf8" }).trim();
const version = /\b(\d+)\.\d+\.\d+\.\d+\b/u.exec(actual);
assert.ok(version, `Could not determine Chrome version: ${actual}`);
const major = Number(version[1]);
if (process.argv.includes("--minimum")) {
  assert.equal(major, Number(minimum), `Minimum qualification must use Chrome ${minimum}, not ${actual}`);
} else {
  assert.ok(major >= Number(minimum), `Unsupported browser: ${actual}; need Chrome ${minimum}+`);
}
console.log(`Verified ${actual} against minimum ${minimum}`);
