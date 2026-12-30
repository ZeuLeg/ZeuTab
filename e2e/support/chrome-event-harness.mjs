import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitFor(check, message, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(40);
  }
  throw new Error(`${message}${lastError ? `; last error: ${lastError.message}` : ""}`);
}

function withTimeout(promise, message, timeoutMs = 4000) {
  return Promise.race([
    promise,
    sleep(timeoutMs).then(() => {
      throw new Error(message);
    }),
  ]);
}

export class CdpConnection {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();

    socket.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (!message.id) {
        for (const listener of this.listeners.get(message.method) ?? []) {
          listener(message.params ?? {});
        }
        return;
      }
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message));
      else pending.resolve(message.result);
    });

    const rejectPending = () => {
      for (const pending of this.pending.values()) {
        pending.reject(new Error("CDP connection closed"));
      }
      this.pending.clear();
    };
    socket.addEventListener("close", rejectPending);
    socket.addEventListener("error", rejectPending);
  }

  static async connect(url) {
    const socket = new WebSocket(url);
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve, { once: true });
      socket.addEventListener(
        "error",
        () => reject(new Error(`Failed to connect to ${url}`)),
        { once: true }
      );
    });
    return new CdpConnection(socket);
  }

  on(method, listener) {
    let listeners = this.listeners.get(method);
    if (!listeners) {
      listeners = new Set();
      this.listeners.set(method, listeners);
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.listeners.delete(method);
    };
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const result = await withTimeout(
      this.send("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
      }),
      "Runtime.evaluate timed out"
    );
    if (result.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.exception?.description ||
          result.exceptionDetails.text ||
          "Runtime evaluation failed"
      );
    }
    return result.result.value;
  }

  close() {
    this.socket.close();
  }
}

export async function getTargets(port) {
  return fetch(`http://127.0.0.1:${port}/json/list`).then((response) => response.json());
}

export async function connectBrowser(port) {
  const info = await fetch(`http://127.0.0.1:${port}/json/version`).then((response) => response.json());
  return CdpConnection.connect(info.webSocketDebuggerUrl);
}

export async function browserCommand(port, method, params = {}) {
  const browser = await connectBrowser(port);
  try {
    return await withTimeout(browser.send(method, params), `${method} timed out`);
  } finally {
    browser.close();
  }
}

async function openServiceWorkerDomainCandidates(port) {
  const candidates = [];
  const failures = [];

  try {
    candidates.push({ label: "browser", connection: await connectBrowser(port) });
  } catch (error) {
    failures.push(`browser CDP connection: ${error.message}`);
  }

  try {
    const page = await waitFor(
      async () =>
        (await getTargets(port)).find(
          (target) => target.type === "page" && target.webSocketDebuggerUrl
        ),
      "No page target available for service-worker control",
      2500
    );
    candidates.push({
      label: "page",
      connection: await CdpConnection.connect(page.webSocketDebuggerUrl),
    });
  } catch (error) {
    failures.push(`page CDP connection: ${error.message}`);
  }

  return { candidates, failures };
}

async function discoverServiceWorkerRegistration(port, workerSuffix, timeoutMs = 5000) {
  const registrations = new Map();
  const versions = new Map();
  const { candidates, failures } = await openServiceWorkerDomainCandidates(port);
  const enabled = [];

  const recordRegistrations = ({ registrations: updated = [] }) => {
    for (const registration of updated) {
      if (registration.isDeleted) registrations.delete(registration.registrationId);
      else registrations.set(registration.registrationId, registration);
    }
  };
  const recordVersions = ({ versions: updated = [] }) => {
    for (const version of updated) versions.set(version.versionId, version);
  };

  for (const candidate of candidates) {
    candidate.stopRegistrationListener = candidate.connection.on(
      "ServiceWorker.workerRegistrationUpdated",
      recordRegistrations
    );
    candidate.stopVersionListener = candidate.connection.on(
      "ServiceWorker.workerVersionUpdated",
      recordVersions
    );
    try {
      await withTimeout(
        candidate.connection.send("ServiceWorker.enable"),
        `ServiceWorker.enable timed out on ${candidate.label}`,
        2000
      );
      enabled.push(candidate);
    } catch (error) {
      failures.push(`${candidate.label} ServiceWorker.enable: ${error.message}`);
      candidate.stopRegistrationListener();
      candidate.stopVersionListener();
      candidate.connection.close();
    }
  }

  if (enabled.length === 0) {
    throw new Error(`ServiceWorker domain unavailable: ${failures.join(" | ")}`);
  }

  try {
    return await waitFor(
      () => {
        for (const version of versions.values()) {
          if (
            version.scriptURL?.startsWith("chrome-extension://") &&
            version.scriptURL.endsWith(workerSuffix)
          ) {
            const registration = registrations.get(version.registrationId);
            if (registration) {
              return {
                scopeURL: registration.scopeURL,
                scriptURL: version.scriptURL,
                runningStatus: version.runningStatus,
                source: "service-worker-registration",
              };
            }
          }
        }
        return false;
      },
      `No matching service-worker registration for ${workerSuffix}`,
      timeoutMs
    );
  } catch (error) {
    throw new Error(
      `${error.message}; observed registrations=${registrations.size}; observed versions=${versions.size}; transport failures=${failures.length}`,
      { cause: error }
    );
  } finally {
    for (const candidate of enabled) {
      candidate.stopRegistrationListener();
      candidate.stopVersionListener();
      try {
        await candidate.connection.send("ServiceWorker.disable");
      } catch {
        // The diagnostic connection may already have closed.
      }
      candidate.connection.close();
    }
  }
}

async function startRegisteredServiceWorker(port, scopeURL) {
  const { candidates, failures } = await openServiceWorkerDomainCandidates(port);
  let lastError;

  for (const candidate of candidates) {
    let enabled = false;
    try {
      await withTimeout(
        candidate.connection.send("ServiceWorker.enable"),
        `ServiceWorker.enable timed out on ${candidate.label}`,
        2000
      );
      enabled = true;
      await withTimeout(
        candidate.connection.send("ServiceWorker.startWorker", { scopeURL }),
        `ServiceWorker.startWorker timed out on ${candidate.label}`,
        2500
      );
      for (const other of candidates) {
        if (other !== candidate) other.connection.close();
      }
      return candidate.label;
    } catch (error) {
      lastError = error;
      failures.push(`${candidate.label} worker start: ${error.message}`);
    } finally {
      if (enabled) {
        try {
          await candidate.connection.send("ServiceWorker.disable");
        } catch {
          // Chrome may close the diagnostic connection during worker startup.
        }
      }
      candidate.connection.close();
    }
  }

  throw new Error(
    `Registered service worker could not be started${lastError ? `: ${lastError.message}` : ""}; ${failures.join(" | ")}`,
    { cause: lastError }
  );
}

async function waitForProcessExit(chrome, timeoutMs) {
  if (chrome.exitCode !== null) return true;
  return Promise.race([
    new Promise((resolve) => chrome.once("exit", () => resolve(true))),
    sleep(timeoutMs).then(() => false),
  ]);
}

export async function removeProfileDir(profileDir) {
  let lastError;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await rm(profileDir, { recursive: true, force: true });
      return;
    } catch (error) {
      lastError = error;
      if (error?.code !== "ENOTEMPTY" && error?.code !== "EBUSY") throw error;
      await sleep(100 * (attempt + 1));
    }
  }
  throw lastError;
}

async function cleanUpChrome(chrome, profileDir, { removeProfile = true, port = null, graceful = false } = {}) {
  if (graceful && port !== null && chrome?.exitCode === null) {
    try {
      await browserCommand(port, "Browser.close");
    } catch {
      // Chrome closes the browser CDP socket as it exits.
    }
    await waitForProcessExit(chrome, 5000);
  }
  if (chrome?.exitCode === null) {
    chrome.kill("SIGTERM");
    await waitForProcessExit(chrome, 1000);
  }
  if (chrome?.exitCode === null) {
    chrome.kill("SIGKILL");
    await waitForProcessExit(chrome, 1000);
  }
  if (removeProfile) await removeProfileDir(profileDir);
}

export async function launchChromeWithExtension({
  extensionPath,
  workerSuffix,
  additionalExtensionPaths = [],
  profilePrefix = "zeutab-event-lab-",
  profileDir: providedProfileDir,
  keepProfileOnClose = false,
  initialUrls = ["about:blank"],
}) {
  const chromePath = process.env.CHROME_PATH || "google-chrome";
  const extensionPaths = [extensionPath, ...additionalExtensionPaths].join(",");
  const profileDir = providedProfileDir ?? await mkdtemp(path.join(os.tmpdir(), profilePrefix));
  const removeOnError = !providedProfileDir && !keepProfileOnClose;
  const stderr = [];
  let chrome;

  try {
    if (providedProfileDir) {
      await rm(path.join(profileDir, "DevToolsActivePort"), { force: true });
    }
    chrome = spawn(
      chromePath,
      [
        "--headless=new",
        "--no-sandbox",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-networking",
        "--disable-component-update",
        `--disable-extensions-except=${extensionPaths}`,
        `--load-extension=${extensionPaths}`,
        `--user-data-dir=${profileDir}`,
        "--remote-debugging-port=0",
        ...initialUrls,
      ],
      { stdio: ["ignore", "ignore", "pipe"] }
    );
  } catch (error) {
    if (removeOnError) await removeProfileDir(profileDir);
    throw error;
  }

  chrome.stderr.setEncoding("utf8");
  chrome.stderr.on("data", (chunk) => stderr.push(chunk));
  chrome.on("error", (error) => stderr.push(`${error.message}\n`));

  const matchesWorker = (target) =>
    target.type === "service_worker" &&
    target.url.startsWith("chrome-extension://") &&
    target.url.endsWith(workerSuffix);

  try {
    const port = await waitFor(async () => {
      try {
        const text = await readFile(path.join(profileDir, "DevToolsActivePort"), "utf8");
        return Number(text.split("\n")[0]);
      } catch {
        if (chrome.exitCode !== null) {
          throw new Error(stderr.join("") || `Chrome exited with ${chrome.exitCode}`);
        }
        return false;
      }
    }, "Chrome did not expose a DevTools port");

    let registration;
    let workerEverObserved = false;
    let workerAppearances = 0;
    let lastWorkerTargetId;
    let deliberateWakeAttempts = 0;

    const observeWorker = async () => {
      const worker = (await getTargets(port)).find(matchesWorker);
      if (worker) {
        workerEverObserved = true;
        const targetId = worker.targetId ?? worker.id;
        if (targetId && targetId !== lastWorkerTargetId) {
          workerAppearances += 1;
          lastWorkerTargetId = targetId;
        }
      }
      return worker;
    };

    const diagnostics = async () => {
      const processState =
        chrome.exitCode === null ? "running" : `exited(${chrome.exitCode})`;
      let targetState;
      try {
        const targets = await getTargets(port);
        const matchingTargets = targets.filter(matchesWorker).length;
        targetState = `matchingWorkerTargets=${matchingTargets}`;
      } catch (error) {
        targetState = `targetLookup=unavailable(${error.message})`;
      }
      return [
        `Chrome=${processState}`,
        `registration=${registration ? "confirmed" : "unconfirmed"}`,
        targetState,
        `workerPreviouslyObserved=${workerEverObserved}`,
        `workerAppearances=${workerAppearances}`,
        `deliberateWakeAttempts=${deliberateWakeAttempts}`,
      ].join("; ");
    };

    const findWorker = async (timeoutMs = 5000) => {
      try {
        return await waitFor(observeWorker, "Extension worker target not found", timeoutMs);
      } catch (error) {
        throw new Error(`${error.message}; ${await diagnostics()}`, { cause: error });
      }
    };

    try {
      registration = await discoverServiceWorkerRegistration(port, workerSuffix);
    } catch (registrationError) {
      try {
        const worker = await findWorker(2500);
        registration = {
          scopeURL: new URL("/", worker.url).href,
          scriptURL: worker.url,
          source: "observed-worker-target-fallback",
        };
      } catch (workerError) {
        throw new Error(
          `Extension load/service-worker registration was not confirmed for ${workerSuffix}; registration discovery: ${registrationError.message}; worker discovery: ${workerError.message}; ${await diagnostics()}`,
          { cause: registrationError }
        );
      }
    }

    const ensureWorkerExecutionContext = async (
      reason = "extension evaluation",
      timeoutMs = 3000
    ) => {
      const existing = await observeWorker();
      if (existing) return existing;

      deliberateWakeAttempts += 1;
      try {
        await startRegisteredServiceWorker(port, registration.scopeURL);
      } catch (error) {
        throw new Error(
          `Extension worker wake attempt failed during ${reason}: ${error.message}; ${await diagnostics()}`,
          { cause: error }
        );
      }

      try {
        return await findWorker(timeoutMs);
      } catch (error) {
        throw new Error(
          `Extension worker wake attempt completed during ${reason}, but no matching worker target became available; ${await diagnostics()}`,
          { cause: error }
        );
      }
    };

    await ensureWorkerExecutionContext("startup", 5000);

    const evaluateWorker = async (expression) => {
      let lastError;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        let connection;
        try {
          const worker = await ensureWorkerExecutionContext("extension evaluation");
          connection = await CdpConnection.connect(worker.webSocketDebuggerUrl);
          return await connection.evaluate(expression);
        } catch (error) {
          lastError = error;
        } finally {
          connection?.close();
        }
      }
      throw new Error(
        `Extension evaluation failed after bounded retry: ${lastError?.message ?? "unknown error"}; ${await diagnostics()}`,
        { cause: lastError }
      );
    };

    return {
      port,
      profileDir,
      findWorker,
      ensureWorkerExecutionContext,
      evaluateWorker,
      close: () => cleanUpChrome(chrome, profileDir, { removeProfile: !keepProfileOnClose }),
      closeGracefully: () =>
        cleanUpChrome(chrome, profileDir, {
          removeProfile: !keepProfileOnClose,
          port,
          graceful: true,
        }),
    };
  } catch (error) {
    await cleanUpChrome(chrome, profileDir, { removeProfile: removeOnError });
    throw error;
  }
}

export async function createBrowserTarget(port, url) {
  const { targetId } = await browserCommand(port, "Target.createTarget", { url });
  await waitFor(
    async () =>
      (await getTargets(port)).find(
        (target) => target.targetId === targetId || target.id === targetId
      ),
    `Browser target ${targetId} was not created`
  );
  return targetId;
}

export async function activateBrowserTarget(port, targetId) {
  await browserCommand(port, "Target.activateTarget", { targetId });
}

export async function closeBrowserTarget(port, targetId) {
  await browserCommand(port, "Target.closeTarget", { targetId });
}

export async function targetForUrl(port, url) {
  return waitFor(
    async () =>
      (await getTargets(port)).find(
        (target) => target.type === "page" && target.url === url
      ),
    `No page target found for ${url}`
  );
}
