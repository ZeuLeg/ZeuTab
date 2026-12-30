import assert from "node:assert/strict";
import path from "node:path";
import { createServer } from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  activateBrowserTarget,
  CdpConnection,
  closeBrowserTarget,
  connectBrowser,
  createBrowserTarget,
  getTargets,
  launchChromeWithExtension,
  sleep,
  waitFor,
} from "./support/chrome-event-harness.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXTENSION_PATH = process.env.ZEUTAB_EXTENSION_PATH
  ? path.resolve(process.env.ZEUTAB_EXTENSION_PATH)
  : path.resolve(__dirname, "../dist");
console.log(`[product-e2e] extensionPath=${EXTENSION_PATH}`);
const NEW_TAB_URL = "chrome://newtab/";
const NEW_TAB_INTERNAL_URL = "chrome://new-tab-page/";
const NEW_TAB_URLS = new Set([NEW_TAB_URL, NEW_TAB_INTERNAL_URL]);
const BACKGROUND_WORKER_PATH = "/src/background.js";
const syntheticUrl = (name) => `data:text/html,zeutab-${name}`;

async function launchChrome() {
  const browser = await launchChromeWithExtension({
    extensionPath: EXTENSION_PATH,
    workerSuffix: BACKGROUND_WORKER_PATH,
    profilePrefix: "zeutab-e2e-",
  });

  try {
    // A worker CDP target can appear before the extension API is injected.
    // Wait for the actual extension context, not merely its target registration.
    const settingsUrl = await waitFor(
      () => browser.evaluateWorker('typeof chrome !== "undefined" && chrome.runtime?.id ? chrome.runtime.getURL("ui/consent.html") : false'),
      "Extension runtime API was not ready for consent settings"
    );
    const settings = await waitFor(async () =>
      (await getTargets(browser.port)).find((target) => target.type === "page" && target.url === settingsUrl),
      "Fresh install did not open consent settings"
    );
    const page = await CdpConnection.connect(settings.webSocketDebuggerUrl);
    try {
      await waitFor(() => page.evaluate('document.querySelector("#enable")?.disabled === false'), "Consent page not ready");
      await sleep(500);
      assert.equal(await browser.evaluateWorker('(async () => (await chrome.storage.local.get("consentVersion")).consentVersion === undefined)()'), true);
      // MV3 listeners must already be registered before asynchronous consent.
      assert.equal(await browser.evaluateWorker('chrome.tabs.onReplaced.hasListeners()'), true);
      assert.equal(await browser.evaluateWorker('(async () => (await chrome.tabs.query({})).some(tab => tab.url === "chrome://newtab/" || tab.url === "chrome://new-tab-page/"))()'), false, "No automatic anchor before consent");
      await page.evaluate('document.querySelector("#enable").click()');
      await waitFor(() => page.evaluate('document.querySelector("#disable")?.disabled === false'), "Consent not enabled");
      assert.equal(await browser.evaluateWorker('(async () => (await chrome.storage.local.get("consentVersion")).consentVersion)()'), 1);
    } finally {
      page.close();
    }
    await closeBrowserTarget(browser.port, settings.id ?? settings.targetId);
    await waitFor(async () => {
      const targets = await getTargets(browser.port);
      return targets.some(
        (target) => target.type === "page" && NEW_TAB_URLS.has(target.url)
      );
    }, "Startup did not expose a New Tab anchor");

    return {
      browser,
      driver: {
        evaluate: (body) =>
          browser.evaluateWorker(`(async () => { ${body} })()`),
      },
      close: browser.close,
    };
  } catch (error) {
    await browser.close();
    throw error;
  }
}

function isAnchor(tab) {
  if (tab.pinned || tab.groupId !== -1 || (typeof tab.splitViewId === "number" && tab.splitViewId !== -1)) return false;
  if (tab.pendingUrl && !NEW_TAB_URLS.has(tab.pendingUrl)) return false;
  return NEW_TAB_URLS.has(tab.url) || NEW_TAB_URLS.has(tab.pendingUrl);
}

async function queryTabs(driver, query = {}) {
  return driver.evaluate(`
    const tabs = await chrome.tabs.query(${JSON.stringify(query)});
    return tabs.map((tab) => ({
      id: tab.id,
      windowId: tab.windowId,
      index: tab.index,
      url: tab.url,
      pendingUrl: tab.pendingUrl,
      active: tab.active,
      pinned: tab.pinned,
      groupId: tab.groupId,
      splitViewId: tab.splitViewId,
    }));
  `);
}

async function waitForInvariant(driver, windowId) {
  let lastTabs = [];
  try {
    return await waitFor(async () => {
      const tabs = await queryTabs(driver, { windowId });
      lastTabs = tabs;
      const found = tabs.filter(isAnchor);
      return found.length === 1 && found[0].index === tabs.length - 1
        ? { id: windowId, tabs }
        : false;
    }, `Window ${windowId} did not converge to one rightmost New Tab`);
  } catch (error) {
    throw new Error(`${error.message}; tabs=${JSON.stringify(lastTabs)}`);
  }
}

async function waitForActiveTab(driver, windowId, tabId) {
  return waitFor(async () => {
    const active = (await queryTabs(driver, { windowId, active: true }))[0];
    return active?.id === tabId ? active : false;
  }, `Tab ${tabId} did not become active in window ${windowId}`);
}

async function createUserTab(browser, driver, windowId, name) {
  const url = syntheticUrl(name);
  const targetId = await createBrowserTarget(browser.port, url);
  const tab = await waitFor(async () => {
    const found = (await queryTabs(driver, { windowId })).find(
      (candidate) => candidate.url === url
    );
    return found || false;
  }, `Could not resolve browser-created tab ${name}`);
  return { ...tab, targetId, url };
}

async function anchorTarget(browser, driver, windowId) {
  const window = await waitForInvariant(driver, windowId);
  const anchor = window.tabs.find(isAnchor);
  const target = await waitFor(async () => {
    const targets = await getTargets(browser.port);
    return targets.find(
      (candidate) =>
        candidate.type === "page" && NEW_TAB_URLS.has(candidate.url)
    ) || false;
  }, "Could not resolve the New Tab browser target");
  return { anchor, targetId: target.id ?? target.targetId };
}

test("ZeuTab behavior contract in real Chrome", { timeout: 150000 }, async (t) => {
  const launched = await launchChrome();
  t.after(() => launched.close());
  const { browser, driver } = launched;
  // Browser-initiated navigation to a normal local HTTP document reliably
  // creates real history entries; Chrome restricts top-level data: navigation.
  const historyServer = createServer((_request, response) => {
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end("<!doctype html><title>ZeuTab history fixture</title>");
  });
  await new Promise((resolve, reject) => {
    historyServer.once("error", reject);
    historyServer.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise(resolve => historyServer.close(resolve)));
  const historyUrl = name => `http://127.0.0.1:${historyServer.address().port}/${name}`;

  let lastStartupTabs = [];
  const startupAnchor = await waitFor(async () => {
    const tabs = await queryTabs(driver);
    lastStartupTabs = tabs;
    return tabs.find(isAnchor) || false;
  }, `Could not resolve the startup anchor through chrome.tabs; tabs=${JSON.stringify(lastStartupTabs)}`);
  const startupWindowId = startupAnchor.windowId;

  await t.test("reconciles startup and keeps one rightmost anchor", async () => {
    const window = await waitForInvariant(driver, startupWindowId);
    assert.equal(window.tabs.filter(isAnchor).length, 1);
  });

  await t.test("real page-title updates in a settled window cause no populated window reads", async () => {
    // Use an isolated synthetic page/window. Count actual Chrome API calls
    // inside the test-loaded production worker, not elapsed wall-clock time.
    const url = historyUrl("metadata-performance");
    const fixture = await driver.evaluate(`
      const win = await chrome.windows.create({ url: ${JSON.stringify(url)}, focused: false });
      return { windowId: win.id, tabId: win.tabs[0].id };
    `);
    let page;
    try {
      await waitForInvariant(driver, fixture.windowId);
      await waitFor(() => driver.evaluate(`
        const tab = await chrome.tabs.get(${fixture.tabId});
        return tab.status === "complete" && tab.url === ${JSON.stringify(url)};
      `), "Synthetic metadata page did not finish loading");
      const target = await waitFor(async () =>
        (await getTargets(browser.port)).find(candidate => candidate.type === "page" && candidate.url === url),
      "Synthetic metadata target missing");
      page = await CdpConnection.connect(target.webSocketDebuggerUrl);
      await driver.evaluate(`
        const windowId = ${fixture.windowId};
        const tabId = ${fixture.tabId};
        const owner = chrome.windows;
        const original = owner.get;
        let reads = 0;
        let titleEvents = 0;
        let pendingReads = 0;
        let activitySequence = 0;
        let startedAt = performance.now();
        const timeline = [];
        const record = (event, details = {}) => {
          timeline.push({ seq: ++activitySequence, ms: Math.round(performance.now() - startedAt), event, ...details });
        };
        const wrapper = function(...args) {
          if (args[0] !== windowId || args[1]?.populate !== true) {
            return Reflect.apply(original, owner, args);
          }
          const readId = ++reads;
          pendingReads++;
          record("read.start", { readId });
          const finish = (outcome) => {
            pendingReads--;
            record("read.finish", { readId, outcome });
          };
          try {
            const result = Reflect.apply(original, owner, args);
            if (result && typeof result.then === "function") {
              result.then(() => finish("resolved"), () => finish("rejected"));
            } else {
              finish("returned");
            }
            return result;
          } catch (error) {
            finish("threw");
            throw error;
          }
        };
        owner.get = wrapper;
        if (owner.get !== wrapper) throw new Error("Could not install test-only Chrome API counter");
        const listeners = [];
        const listen = (event, listener) => {
          event.addListener(listener);
          listeners.push([event, listener]);
        };
        // Keep the diagnostic local to the synthetic fixture. Record event
        // types and changed keys, not tab content/URLs. Listener registration
        // order can put a read before its corresponding event observation.
        listen(chrome.tabs.onUpdated, (id, change, tab) => {
          if (tab.windowId !== windowId) return;
          const keys = Object.keys(change).sort();
          const titleOnly = id === tabId && keys.length === 1 && typeof change.title === "string";
          if (titleOnly) titleEvents++;
          record("tab.updated", { tabId: id, keys, titleOnly });
        });
        listen(chrome.tabs.onCreated, (tab) => {
          if (tab.windowId === windowId) record("tab.created", { tabId: tab.id });
        });
        listen(chrome.tabs.onRemoved, (id, info) => {
          if (info.windowId === windowId) record("tab.removed", { tabId: id });
        });
        listen(chrome.tabs.onActivated, (info) => {
          if (info.windowId === windowId) record("tab.activated", { tabId: info.tabId });
        });
        listen(chrome.tabs.onMoved, (id, info) => {
          if (info.windowId === windowId) record("tab.moved", { tabId: id });
        });
        listen(chrome.tabs.onDetached, (id, info) => {
          if (info.oldWindowId === windowId) record("tab.detached", { tabId: id });
        });
        listen(chrome.tabs.onAttached, (id, info) => {
          if (info.newWindowId === windowId) record("tab.attached", { tabId: id });
        });
        globalThis.__zeutabMetadataProbe = {
          read: (includeTimeline = false) => ({
            reads, titleEvents, pendingReads, activitySequence,
            ...(includeTimeline ? { timeline: [...timeline] } : {}),
          }),
          reset: () => {
            if (pendingReads !== 0) return false;
            reads = 0;
            titleEvents = 0;
            timeline.length = 0;
            startedAt = performance.now();
            return true;
          },
          stop: () => {
            for (const [event, listener] of listeners) event.removeListener(listener);
            owner.get = original;
          },
        };
        // Positive control: verify the wrapper actually increments.
        await owner.get(windowId, { populate: true });
        return true;
      `);
      assert.ok((await driver.evaluate("return globalThis.__zeutabMetadataProbe.read();")).reads >= 1);
      // Require a quiet window for both tab events and read starts/finishes,
      // not merely two equal read counts while a read may still be in flight.
      // Reset atomically with the last sequence check in the test worker.
      await waitFor(async () => {
        const first = await driver.evaluate("return globalThis.__zeutabMetadataProbe.read();");
        if (first.pendingReads !== 0) return false;
        await sleep(400);
        return driver.evaluate(`
          const probe = globalThis.__zeutabMetadataProbe;
          const last = probe.read();
          return last.activitySequence === ${first.activitySequence}
            && last.pendingReads === 0 && probe.reset();
        `);
      }, "Fixture window never settled");
      for (let index = 1; index <= 10; index++) {
        await page.evaluate(`document.title = "ZeuTab benchmark ${index}"; true;`);
        await waitFor(() => driver.evaluate(`
          return globalThis.__zeutabMetadataProbe.read().titleEvents >= ${index};
        `), `Chrome did not emit title-only update ${index}`);
        await sleep(35);
      }
      await sleep(150);
      const measurement = await driver.evaluate("return globalThis.__zeutabMetadataProbe.read(true);");
      console.log("ZEUTAB_REAL_METADATA_BENCHMARK", JSON.stringify(measurement));
      assert.equal(measurement.titleEvents, 10);
      assert.equal(measurement.reads, 0, "Title updates must not read an already-settled window");
      await waitForInvariant(driver, fixture.windowId);
    } finally {
      page?.close();
      await driver.evaluate(`
        globalThis.__zeutabMetadataProbe?.stop();
        delete globalThis.__zeutabMetadataProbe;
        await chrome.windows.remove(${fixture.windowId});
        return true;
      `);
    }
    await waitForInvariant(driver, startupWindowId);
  });

  await t.test("moves the anchor back when it is moved left", async () => {
    const before = await waitForInvariant(driver, startupWindowId);
    const anchor = before.tabs.filter(isAnchor)[0];
    await driver.evaluate(`await chrome.tabs.move(${anchor.id}, { index: 0 }); return true;`);
    const after = await waitForInvariant(driver, startupWindowId);
    assert.equal(after.tabs.filter(isAnchor)[0].id, anchor.id);
  });

  await t.test("removes duplicate New Tabs", async () => {
    await driver.evaluate(
      `await chrome.tabs.create({ windowId: ${startupWindowId}, active: false });
       await chrome.tabs.create({ windowId: ${startupWindowId}, active: false });
       return true;`
    );
    assert.equal((await waitForInvariant(driver, startupWindowId)).tabs.filter(isAnchor).length, 1);
  });

  await t.test("replaces an anchor that navigates away", async () => {
    const oldAnchorId = (await waitForInvariant(driver, startupWindowId)).tabs.filter(isAnchor)[0].id;
    await driver.evaluate(`await chrome.tabs.update(${oldAnchorId}, { url: "about:blank" }); return true;`);
    const after = await waitForInvariant(driver, startupWindowId);
    assert.notEqual(after.tabs.filter(isAnchor)[0].id, oldAnchorId);
  });

  await t.test("focuses the anchor on a browser-level active tab close", async () => {
    const real = await createUserTab(browser, driver, startupWindowId, "product-active-close");
    await activateBrowserTarget(browser.port, real.targetId);
    await waitForActiveTab(driver, startupWindowId, real.id);
    await closeBrowserTarget(browser.port, real.targetId);
    await waitFor(async () => {
      const window = await waitForInvariant(driver, startupWindowId);
      return window.tabs.filter(isAnchor)[0].active ? true : false;
    }, "Anchor did not become active after browser-level active close");
  });

  await t.test("handles repeated browser-level active closes", async () => {
    for (let index = 0; index < 3; index += 1) {
      const real = await createUserTab(
        browser,
        driver,
        startupWindowId,
        `product-repeated-active-close-${index}`
      );
      await activateBrowserTarget(browser.port, real.targetId);
      await waitForActiveTab(driver, startupWindowId, real.id);
      await closeBrowserTarget(browser.port, real.targetId);
      await waitFor(async () => {
        const window = await waitForInvariant(driver, startupWindowId);
        return window.tabs.filter(isAnchor)[0].active ? true : false;
      }, `Repeated active close ${index} did not focus the anchor`);
    }
  });

  await t.test("does not steal focus on a browser-level background close", async () => {
    const background = await createUserTab(
      browser,
      driver,
      startupWindowId,
      "product-background-close"
    );
    const active = await createUserTab(
      browser,
      driver,
      startupWindowId,
      "product-background-active"
    );
    await activateBrowserTarget(browser.port, active.targetId);
    await waitForActiveTab(driver, startupWindowId, active.id);
    await closeBrowserTarget(browser.port, background.targetId);
    await sleep(300);
    const activeId = (await queryTabs(driver, {
      windowId: startupWindowId,
      active: true,
    }))[0]?.id;
    assert.equal(activeId, active.id);
    await closeBrowserTarget(browser.port, active.targetId);
    await waitForInvariant(driver, startupWindowId);
  });

  await t.test("switch then browser-close old tab preserves the explicit new active tab", async () => {
    const oldTab = await createUserTab(browser, driver, startupWindowId, "product-switch-old");
    const newTab = await createUserTab(browser, driver, startupWindowId, "product-switch-new");
    await activateBrowserTarget(browser.port, oldTab.targetId);
    await waitForActiveTab(driver, startupWindowId, oldTab.id);

    const connection = await connectBrowser(browser.port);
    try {
      await connection.send("Target.activateTarget", { targetId: newTab.targetId });
      await connection.send("Target.closeTarget", { targetId: oldTab.targetId });
    } finally {
      connection.close();
    }

    await waitForActiveTab(driver, startupWindowId, newTab.id);
    await sleep(200);
    assert.equal(
      (await queryTabs(driver, { windowId: startupWindowId, active: true }))[0]?.id,
      newTab.id
    );
    await closeBrowserTarget(browser.port, newTab.targetId);
    await waitForInvariant(driver, startupWindowId);
  });

  await t.test("recovers an active close after the service worker naturally idles", async () => {
    const real = await createUserTab(browser, driver, startupWindowId, "product-cold-active-close");
    await activateBrowserTarget(browser.port, real.targetId);
    await waitForActiveTab(driver, startupWindowId, real.id);

    // Touch the worker after activation so the activation hint write has
    // completed before we wait for a genuine MV3 idle termination.
    await driver.evaluate("return true;");
    await waitFor(
      async () =>
        !(await getTargets(browser.port)).some(
          (target) =>
            target.type === "service_worker" &&
            target.url.endsWith(BACKGROUND_WORKER_PATH)
        ),
      "ZeuTab worker did not become idle before cold active close",
      45000
    );

    await closeBrowserTarget(browser.port, real.targetId);
    await browser.findWorker(5000);
    await waitFor(async () => {
      const window = await waitForInvariant(driver, startupWindowId);
      return window.tabs.filter(isAnchor)[0].active ? true : false;
    }, "Cold-wake active close did not focus the anchor", 10000);
  });

  await t.test("active anchor close recovers through the controller", async () => {
    const { anchor, targetId } = await anchorTarget(browser, driver, startupWindowId);
    await activateBrowserTarget(browser.port, targetId);
    await waitForActiveTab(driver, startupWindowId, anchor.id);
    await closeBrowserTarget(browser.port, targetId);
    await waitFor(async () => {
      const after = await waitForInvariant(driver, startupWindowId);
      const replacement = after.tabs.find(isAnchor);
      return replacement.id !== anchor.id && replacement.active ? true : false;
    }, "Replacement anchor did not become active after active-anchor close");
  });

  await t.test("closes an orphaned anchor window after moving its last content tab back", async () => {
    const moved = await driver.evaluate(
      'const win = await chrome.windows.create({ url: "data:text/html,zeutab-detached-window", focused: false }); return { windowId: win.id, tabId: win.tabs[0].id };'
    );
    await waitForInvariant(driver, moved.windowId);
    await driver.evaluate(
      `await chrome.tabs.move(${moved.tabId}, { windowId: ${startupWindowId}, index: 0 }); return true;`
    );
    await waitFor(async () => driver.evaluate(
      `try { await chrome.windows.get(${moved.windowId}); return false; } catch (error) { return String(error.message).includes("No window with id:"); }`
    ), "Orphaned detached window remained open");
    const source = await waitForInvariant(driver, startupWindowId);
    assert.ok(source.tabs.some((tab) => tab.id === moved.tabId));
  });

  await t.test("cleans up after Chrome temporarily rejects edits during dragging", async () => {
    const moved = await driver.evaluate(
      'const win = await chrome.windows.create({ url: "data:text/html,zeutab-drag-conflict", focused: false }); return { windowId: win.id, tabId: win.tabs[0].id };'
    );
    await waitForInvariant(driver, moved.windowId);

    await driver.evaluate(`
      globalThis.__zeutabOriginalRemove = chrome.tabs.remove.bind(chrome.tabs);
      globalThis.__zeutabForcedDragErrors = 0;
      chrome.tabs.remove = async (...args) => {
        globalThis.__zeutabForcedDragErrors += 1;
        if (globalThis.__zeutabForcedDragErrors <= 4) {
          throw new Error("Tabs cannot be edited right now (user may be dragging a tab).");
        }
        return globalThis.__zeutabOriginalRemove(...args);
      };
      return true;
    `);

    try {
      await driver.evaluate(
        `await chrome.tabs.move(${moved.tabId}, { windowId: ${startupWindowId}, index: 0 }); return true;`
      );
      await waitFor(async () => driver.evaluate(
        `try { await chrome.windows.get(${moved.windowId}); return false; } catch (error) { return String(error.message).includes("No window with id:"); }`
      ), "Orphaned window remained after the documented drag-edit conflict");
      const blocked = await driver.evaluate('return globalThis.__zeutabForcedDragErrors;');
      assert.ok(blocked >= 5, "The test did not exercise the second cleanup round");
    } finally {
      await driver.evaluate(`
        if (globalThis.__zeutabOriginalRemove) {
          chrome.tabs.remove = globalThis.__zeutabOriginalRemove;
        }
        delete globalThis.__zeutabOriginalRemove;
        delete globalThis.__zeutabForcedDragErrors;
        return true;
      `);
    }
  });

  await t.test("preserves an intentionally opened New Tab-only window", async () => {
    const id = await driver.evaluate(
      'const win = await chrome.windows.create({ url: "chrome://newtab/", focused: false }); return win.id;'
    );
    await waitForInvariant(driver, id);
    await sleep(250);
    assert.equal(await driver.evaluate(
      `const win = await chrome.windows.get(${id}); return win.id;`
    ), id);
    await driver.evaluate(`await chrome.windows.remove(${id}); return true;`);
  });

  await t.test("reconciles both windows after a cross-window move", async () => {
    const secondWindowId = await driver.evaluate(
      'const win = await chrome.windows.create({ url: "about:blank", focused: false }); return win.id;'
    );
    await waitForInvariant(driver, secondWindowId);
    const firstAnchorId = (await waitForInvariant(driver, startupWindowId)).tabs.filter(isAnchor)[0].id;
    await driver.evaluate(
      `await chrome.tabs.move(${firstAnchorId}, { windowId: ${secondWindowId}, index: 0 }); return true;`
    );
    await waitForInvariant(driver, startupWindowId);
    await waitForInvariant(driver, secondWindowId);
    await driver.evaluate(`await chrome.windows.remove(${secondWindowId}); return true;`);
  });

  await t.test("preserves a pinned native New Tab and creates an unpinned replacement", async () => {
    const before = await waitForInvariant(driver, startupWindowId);
    const pinned = before.tabs.find(isAnchor);
    await driver.evaluate(`await chrome.tabs.update(${pinned.id}, { pinned: true }); return true;`);
    const after = await waitForInvariant(driver, startupWindowId);
    assert.equal(after.tabs.find((tab) => tab.id === pinned.id)?.pinned, true);
    assert.notEqual(after.tabs.find(isAnchor).id, pinned.id);
    await driver.evaluate(`await chrome.tabs.remove(${pinned.id}); return true;`);
    await waitForInvariant(driver, startupWindowId);
  });

  await t.test("preserves New Tabs and content inside a user tab group", async () => {
    const contentId = await driver.evaluate(`
      const tab = await chrome.tabs.create({ windowId: ${startupWindowId}, url: "about:blank", active: false });
      return tab.id;
    `);
    const before = await waitForInvariant(driver, startupWindowId);
    const grouped = before.tabs.find(isAnchor);
    const groupId = await driver.evaluate(`
      return chrome.tabs.group({ tabIds: [${contentId}, ${grouped.id}] });
    `);
    const after = await waitForInvariant(driver, startupWindowId);
    assert.equal(after.tabs.find((tab) => tab.id === grouped.id)?.groupId, groupId);
    assert.equal(after.tabs.find((tab) => tab.id === contentId)?.groupId, groupId);
    assert.notEqual(after.tabs.find(isAnchor).id, grouped.id);
    await driver.evaluate(`await chrome.tabs.remove([${contentId}, ${grouped.id}]); return true;`);
    await waitForInvariant(driver, startupWindowId);
  });

  await t.test("preserves native New Tabs inside a real Split View and after unsplitting", async (subtest) => {
    const support = await driver.evaluate(`
      return {
        major: Number(/Chrome\\/(\\d+)/.exec(navigator.userAgent)?.[1]),
        canUnsplit: typeof chrome.tabs.unsplit === "function",
        canCreateSplit: typeof chrome.tabs.createSplit === "function",
      };
    `);
    assert.ok(Number.isInteger(support.major), "Could not determine Chrome milestone");
    // Metadata exists starting at 140, but automated split creation starts at 155.
    if (support.major < 155) {
      subtest.skip(`Chrome ${support.major} has no Split View creation API`);
      return;
    }
    assert.ok(support.canCreateSplit && support.canUnsplit, "Chrome 155+ must expose native Split View APIs");
    const before = await waitForInvariant(driver, startupWindowId);
    const anchor = before.tabs.find(isAnchor);
    const contentId = await driver.evaluate(`
      const tab = await chrome.tabs.create({
        windowId: ${startupWindowId},
        index: ${anchor.index},
        url: "about:blank",
        active: false
      });
      return tab.id;
    `);
    const ready = await waitForInvariant(driver, startupWindowId);
    const content = ready.tabs.find(tab => tab.id === contentId);
    assert.equal(ready.tabs.find(isAnchor).id, anchor.id);
    assert.equal(content.index, ready.tabs.find(isAnchor).index - 1);
    const splitViewId = await driver.evaluate(`
      return chrome.tabs.createSplit([${contentId}, ${anchor.id}]);
    `);
    assert.ok(Number.isInteger(splitViewId) && splitViewId !== -1);
    const after = await waitForInvariant(driver, startupWindowId);
    assert.equal(after.tabs.find(tab => tab.id === anchor.id)?.splitViewId, splitViewId);
    assert.equal(after.tabs.find(tab => tab.id === contentId)?.splitViewId, splitViewId);
    assert.notEqual(after.tabs.find(isAnchor).id, anchor.id);
    await driver.evaluate(`await chrome.tabs.unsplit(${splitViewId}); return true;`);
    // The original user-organized tab is the protected survivor, not disposable.
    const unsplit = await waitForInvariant(driver, startupWindowId);
    assert.equal(unsplit.tabs.find(isAnchor).id, anchor.id);
    assert.equal(unsplit.tabs.find(tab => tab.id === contentId)?.splitViewId, -1);
    await driver.evaluate(`await chrome.tabs.remove(${contentId}); return true;`);
    await waitForInvariant(driver, startupWindowId);
  });

  await t.test("disallows incognito access and leaves an isolated private context alone", async () => {
    assert.deepEqual(
      await driver.evaluate(`
        return {
          policy: chrome.runtime.getManifest().incognito,
          allowed: await chrome.extension.isAllowedIncognitoAccess()
        };
      `),
      { policy: "not_allowed", allowed: false }
    );

    const connection = await connectBrowser(browser.port);
    let browserContextId;
    try {
      // A CDP-created private context contains only synthetic test pages, never
      // personal browsing data. Keep the real Chrome manifest enforcement in scope.
      ({ browserContextId } = await connection.send("Target.createBrowserContext"));
      const url = syntheticUrl("incognito-isolation");
      const { targetId } = await connection.send("Target.createTarget", { url, browserContextId });
      await waitFor(async () => {
        const { targetInfos } = await connection.send("Target.getTargets");
        return targetInfos.some((target) => target.targetId === targetId && target.url === url);
      }, "Private test page did not load");

      // Allow normal reconciliation to settle, then independently observe that
      // the private context has not gained a New Tab anchor.
      await sleep(250);
      const { targetInfos } = await connection.send("Target.getTargets");
      const privatePages = targetInfos.filter(
        (target) => target.browserContextId === browserContextId && target.type === "page"
      );
      assert.deepEqual(privatePages.map((target) => target.url), [url]);
      assert.deepEqual(
        await driver.evaluate(`
          const tabs = await chrome.tabs.query({});
          const windows = await chrome.windows.getAll();
          return {
            privateTabVisible: tabs.some((tab) => tab.incognito || tab.url === ${JSON.stringify(url)}),
            privateWindowVisible: windows.some((window) => window.incognito)
          };
        `),
        { privateTabVisible: false, privateWindowVisible: false }
      );
      await waitForInvariant(driver, startupWindowId);
    } finally {
      try {
        if (browserContextId) await connection.send("Target.disposeBrowserContext", { browserContextId });
      } finally {
        connection.close();
      }
    }
  });
  await t.test("withdraws consent, clears hints, stops management, and can re-enable", async () => {
    await createUserTab(browser, driver, startupWindowId, "consent-withdrawal");
    const settingsUrl = await browser.evaluateWorker('chrome.runtime.getURL("ui/consent.html")');
    const targetId = await createBrowserTarget(browser.port, settingsUrl);
    const target = await waitFor(async () => (await getTargets(browser.port)).find(page => (page.id ?? page.targetId) === targetId), "Settings tab missing");
    const page = await CdpConnection.connect(target.webSocketDebuggerUrl);
    try {
      await waitFor(() => page.evaluate('document.querySelector("#disable")?.disabled === false'), "Disable control not ready");
      await page.evaluate('document.querySelector("#disable").click()');
      await waitFor(() => page.evaluate('document.querySelector("#enable")?.disabled === false'), "Consent not withdrawn");
      await waitFor(() => driver.evaluate('return Object.keys(await chrome.storage.session.get(null)).length === 0;'), "Session hints not cleared");
      const marker = await driver.evaluate('return (await chrome.storage.local.get("consentVersion")).consentVersion ?? null;');
      assert.equal(marker, null);
      const anchor = (await queryTabs(driver, { windowId: startupWindowId })).find(isAnchor);
      await driver.evaluate(`await chrome.tabs.remove(${anchor.id}); return true;`);
      await sleep(500);
      assert.equal((await queryTabs(driver, { windowId: startupWindowId })).some(isAnchor), false);
      await page.evaluate('document.querySelector("#enable").click()');
      await waitForInvariant(driver, startupWindowId);
    } finally {
      page.close();
      await closeBrowserTarget(browser.port, targetId);
    }
  });

  // Chrome may replace the initial New Tab history entry during the first
  // navigation. Construct a non-initial New Tab entry and inspect the real
  // navigation controller before exercising browser history traversal.
  async function buildHistory(id, name) {
    const windowId = startupWindowId;
    const seed = historyUrl(`${name}-seed`);
    const destination = historyUrl(name);
    async function commit(url, predicate) {
      await driver.evaluate(`await chrome.tabs.update(${id}, { active: true, url: ${JSON.stringify(url)} }); return true;`);
      await waitFor(async () => (await queryTabs(driver, { windowId })).some(tab => tab.id === id && predicate(tab.url)), `Navigation did not commit: ${url}`);
    }
    await commit(seed, url => url === seed);
    await waitForInvariant(driver, windowId);
    await commit(NEW_TAB_URL, url => NEW_TAB_URLS.has(url));
    await waitFor(async () => {
      const tabs = await queryTabs(driver, { windowId });
      const anchors = tabs.filter(isAnchor);
      return anchors.length === 1 && anchors[0].id === id && anchors[0].index === tabs.length - 1;
    }, "Explicit New Tab entry did not become anchor");
    const target = await waitFor(async () => {
      const pages = await getTargets(browser.port);
      // Exactly one unpinned/ungrouped/unsplit New Tab exists at this point.
      return pages.find(page => page.type === "page" && NEW_TAB_URLS.has(page.url));
    }, "New Tab target missing");
    const connection = await CdpConnection.connect(target.webSocketDebuggerUrl);
    try {
      await connection.send("Page.navigate", { url: destination, transitionType: "typed" });
      await waitFor(async () => (await queryTabs(driver, { windowId })).some(tab => tab.id === id && tab.url === destination), "Destination did not commit");
      const history = await connection.send("Page.getNavigationHistory");
      const previous = history.entries[history.currentIndex - 1];
      assert.ok(previous && NEW_TAB_URLS.has(previous.url), `Test precondition: New Tab must be the previous real history entry; ${JSON.stringify(history)}`);
      const current = history.entries[history.currentIndex];
      assert.equal(current.url, destination);
      return {
        id, destination, previousId: previous.id, destinationId: current.id, connection,
        disposable: (await waitForInvariant(driver, windowId)).tabs.find(isAnchor).id,
      };
    } catch (error) {
      connection.close();
      throw error;
    }
  }

  async function traverse(fixture, direction) {
    await driver.evaluate(`await chrome.tabs.update(${fixture.id}, { active: true }); return true;`);
    await fixture.connection.send("Page.navigateToHistoryEntry", { entryId: direction === "back" ? fixture.previousId : fixture.destinationId });
  }

  async function waitForReturned(id, expectedIds) {
    await waitFor(async () => {
      const tabs = await queryTabs(driver, { windowId: startupWindowId });
      const anchors = tabs.filter(isAnchor);
      const rightmost = anchors.find(tab => tab.index === tabs.length - 1);
      return rightmost?.id === id && rightmost.active && NEW_TAB_URLS.has(rightmost.url) &&
        anchors.length === expectedIds.length && expectedIds.every(expected => anchors.some(tab => tab.id === expected));
    }, "Returning tab was not preserved as the rightmost anchor");
  }

  async function forward(fixture) {
    await traverse(fixture, "forward");
    await waitFor(async () => (await queryTabs(driver, { windowId: startupWindowId })).some(tab => tab.id === fixture.id && tab.url === fixture.destination), "Forward history was lost");
    return (await waitForInvariant(driver, startupWindowId)).tabs.find(isAnchor).id;
  }

  await t.test("Back to New Tab preserves tab identity and Forward history even after a stale-proof cold wake", async () => {
    const initial = (await waitForInvariant(driver, startupWindowId)).tabs.find(isAnchor).id;
    const first = await buildHistory(initial, "history-first");
    try {
      assert.notEqual(first.disposable, first.id);
      await traverse(first, "back");
      await waitForReturned(first.id, [first.id]);
      assert.equal((await queryTabs(driver, { windowId: startupWindowId })).some(tab => tab.id === first.disposable), false);
      const newAnchor = await forward(first);
      assert.notEqual(newAnchor, first.id);
      const second = await buildHistory(newAnchor, "history-second");
      try {
        await traverse(second, "back");
        await waitForReturned(second.id, [second.id]);
        await traverse(first, "back");
        await waitForReturned(first.id, [first.id, second.id]);
        await sleep(250);
        const both = (await queryTabs(driver, { windowId: startupWindowId })).filter(isAnchor);
        assert.deepEqual(both.map(tab => tab.id).sort(), [first.id, second.id].sort());

        // Model a stale proof left behind by an older runtime when both its
        // invalidation write and cleanup failed. Both tabs have real Forward
        // entries. Natural idle termination must not give that ID authority.
        await driver.evaluate(`await chrome.storage.session.set({ freshAnchorTabIds: [${first.id}] }); return true;`);
        await waitFor(
          async () => !(await getTargets(browser.port)).some(
            target => target.type === "service_worker" &&
              target.url.endsWith(BACKGROUND_WORKER_PATH)
          ),
          "ZeuTab worker did not become idle before the stale-proof wake",
          45000
        );
        // A browser-created content tab wakes the worker and requests actual
        // structural reconciliation, without accessing its internals.
        const wake = await createUserTab(browser, driver, startupWindowId, "stale-proof-wake");
        await waitFor(async () => {
          const tabs = await queryTabs(driver, { windowId: startupWindowId });
          const anchors = tabs.filter(isAnchor);
          return anchors.length === 2 &&
            [first.id, second.id].every(id => anchors.some(tab => tab.id === id)) &&
            anchors.some(tab => tab.index === tabs.length - 1);
        }, "Stale proof caused a history-bearing New Tab to disappear");
        await sleep(250);
        const afterWake = (await queryTabs(driver, { windowId: startupWindowId })).filter(isAnchor);
        assert.deepEqual(afterWake.map(tab => tab.id).sort(), [first.id, second.id].sort());
        await closeBrowserTarget(browser.port, wake.targetId);
        await forward(second);
        await forward(first);
      } finally {
        second.connection.close();
      }
    } finally {
      first.connection.close();
    }
  });

  await t.test("a duplicated history-bearing New Tab is not treated as a fresh birth", async () => {
    const windowId = startupWindowId;
    const anchor = (await waitForInvariant(driver, windowId)).tabs.find(isAnchor).id;
    const fixture = await buildHistory(anchor, "history-duplicate");
    try {
      await traverse(fixture, "back");
      await waitForReturned(anchor, [anchor]);
      const knownTargets = new Set((await getTargets(browser.port)).map(page => page.id ?? page.targetId));
      const clone = await driver.evaluate(`return (await chrome.tabs.duplicate(${anchor})).id;`);
      await waitFor(async () => {
        const tabs = await queryTabs(driver, { windowId });
        return [anchor, clone].every(id => tabs.some(tab => tab.id === id && NEW_TAB_URLS.has(tab.url)));
      }, "Original or duplicated history-bearing tab was removed");
      const cloneTarget = await waitFor(async () => (await getTargets(browser.port)).find(page =>
        page.type === "page" && NEW_TAB_URLS.has(page.url) && !knownTargets.has(page.id ?? page.targetId)), "Clone target missing");
      const cloned = await CdpConnection.connect(cloneTarget.webSocketDebuggerUrl);
      try {
        const cloneHistory = await cloned.send("Page.getNavigationHistory");
        const next = cloneHistory.entries[cloneHistory.currentIndex + 1];
        assert.equal(next?.url, fixture.destination, "Chrome must clone the Forward entry");
        await sleep(250);
        const tabs = await queryTabs(driver, { windowId });
        assert.ok([anchor, clone].every(id => tabs.some(tab => tab.id === id)));
        await traverse(fixture, "forward");
        await cloned.send("Page.navigateToHistoryEntry", { entryId: next.id });
        await waitFor(async () => {
          const tabs = await queryTabs(driver, { windowId });
          return [anchor, clone].every(id => tabs.some(tab => tab.id === id && tab.url === fixture.destination));
        }, "Cloned tab history was lost");
        await waitForInvariant(driver, windowId);
      } finally {
        cloned.close();
      }
    } finally {
      fixture.connection.close();
    }
  });

});
