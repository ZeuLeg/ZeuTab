import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  getTargets,
  launchChromeWithExtension,
  waitFor,
} from "./support/chrome-event-harness.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROBE_PATH = path.resolve(__dirname, "fixtures/worker-lifecycle-probe");
const WORKER_SUFFIX = "/worker-lifecycle-probe.js";

const isProbeWorker = (target) =>
  target.type === "service_worker" && target.url.endsWith(WORKER_SUFFIX);

test(
  "extension evaluation deliberately restores a naturally dormant worker execution context",
  { timeout: 60000 },
  async (t) => {
    const browser = await launchChromeWithExtension({
      extensionPath: PROBE_PATH,
      workerSuffix: WORKER_SUFFIX,
      profilePrefix: "zeutab-worker-probe-",
    });
    t.after(() => browser.close());

    assert.ok(await browser.findWorker());
    await waitFor(
      async () => !(await getTargets(browser.port)).some(isProbeWorker),
      "Worker lifecycle probe did not naturally become dormant",
      45000
    );

    assert.equal(
      await browser.evaluateWorker("globalThis.__zeutabWorkerLifecycleProbe"),
      "ready"
    );
  }
);
