import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { CdpConnection, getTargets, launchChromeWithExtension, sleep, waitFor } from "./support/chrome-event-harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const extensionPath = path.resolve(here, "../dist");
const fixturePath = path.join(here, "fixtures/redirect-newtab");

test("a redirecting extension cannot trigger unlimited ZeuTab creation and the consent badge is accurate", async () => {
  const browser = await launchChromeWithExtension({
    extensionPath, workerSuffix: "/src/background.js",
    additionalExtensionPaths: [fixturePath], profilePrefix: "zeutab-redirect-e2e-",
  });
  const evaluate = (body) => browser.evaluateWorker(`(async () => { ${body} })()`);
  try {
    const settingsUrl = await waitFor(
      () => browser.evaluateWorker('typeof chrome !== "undefined" && chrome.runtime?.id ? chrome.runtime.getURL("ui/consent.html") : false'),
      "No ZeuTab consent settings URL"
    );
    const target = await waitFor(async () =>
      (await getTargets(browser.port)).find(t => t.type === "page" && t.url === settingsUrl),
      "New user consent settings did not open"
    );
    await waitFor(() => evaluate('return (await chrome.action.getBadgeText({})) === "OFF" && (await chrome.action.getTitle({})) === chrome.i18n.getMessage("actionDisabled");'),
      "Inactive extension did not show OFF");
    assert.equal(await evaluate('return (await chrome.action.getTitle({})) === chrome.i18n.getMessage("actionDisabled");'), true);
    // Confirm the competing extension registered before consent is granted.
    await waitFor(async () => (await getTargets(browser.port)).some(t =>
      t.type === "service_worker" && t.url.endsWith("/redirect.js")), "Redirect fixture did not register");
    const page = await CdpConnection.connect(target.webSocketDebuggerUrl);
    const evaluatePage = (body) => page.evaluate(`(async () => { ${body} })()`);
    const samples = [];
    let baseline;
    let testWindowId;
    const snapshot = () => evaluatePage('return globalThis.__zeutabGuardProbe.snapshot();');
    try {
      await waitFor(() => page.evaluate('document.querySelector("#enable")?.disabled === false'), "Consent page not ready");
      // Observe synthetic tabs without intercepting production Chrome calls.
      // Capture only numeric IDs, URL classes and this test's guard state.
      await page.evaluate(`(() => {
        const events = [];
        const started = performance.now();
        const kind = url => !url ? "empty" :
          ["chrome://newtab/", "chrome://new-tab-page/"].includes(url) ? "native" :
          url.endsWith("/redirected.html") ? "redirect" :
          url.endsWith("/ui/consent.html") ? "consent" : "other";
        const tabEvidence = t => ({
          id: t.id, windowId: t.windowId, active: t.active, pinned: t.pinned,
          groupId: t.groupId, kind: kind(t.url), pendingKind: kind(t.pendingUrl),
        });
        const record = event => {
          if (events.length < 250) events.push({ ms: Math.round(performance.now() - started), ...event });
        };
        const guardEvidence = value => value ? {
          count: value.count, tabId: value.tabId, blocked: value.blocked,
        } : null;
        chrome.tabs.onCreated.addListener(t => record({ event: "created", ...tabEvidence(t) }));
        chrome.tabs.onUpdated.addListener((_id, change, t) =>
          record({ event: "updated", keys: Object.keys(change), ...tabEvidence(t) }));
        chrome.tabs.onActivated.addListener(info => record({ event: "activated", ...info }));
        chrome.tabs.onRemoved.addListener((id, info) => record({ event: "removed", id, ...info }));
        chrome.storage.onChanged.addListener((changes, area) => {
          if (area !== "session") return;
          for (const [key, change] of Object.entries(changes)) {
            if (key.startsWith("anchorCreation:")) record({
              event: "guard", windowId: Number(key.slice("anchorCreation:".length)),
              old: guardEvidence(change.oldValue), value: guardEvidence(change.newValue),
            });
          }
        });
        globalThis.__zeutabGuardProbe = {
          events,
          async snapshot() {
            const state = await chrome.storage.session.get(null);
            return {
              tabs: (await chrome.tabs.query({})).map(tabEvidence),
              guards: Object.fromEntries(Object.entries(state).filter(([key]) =>
                key.startsWith("anchorCreation:")).map(([key, value]) => [key, guardEvidence(value)])),
            };
          },
        };
      })()`);
      testWindowId = await evaluatePage('return (await chrome.tabs.getCurrent()).windowId;');
      // Old Chrome may create startup tabs before consent. Record their
      // identities before enabling, rather than mistaking them for owned
      // automatic creations. No guard may exist before explicit consent.
      await sleep(250);
      baseline = await snapshot();
      assert.deepEqual(baseline.guards, {}, "Creation guard appeared before consent");
      assert.equal(await evaluatePage('return (await chrome.storage.local.get("consentVersion")).consentVersion === undefined;'), true);
      const baselineIds = new Set(baseline.tabs.map(t => t.id));
      const newRedirectsInWindow = (sample, windowId) => sample.tabs.filter(t =>
        !baselineIds.has(t.id) && t.windowId === windowId && t.kind === "redirect");
      const sampleNow = async () => {
        const sample = await snapshot();
        if (samples.length < 30) samples.push(sample);
        return sample;
      };
      await page.evaluate('document.querySelector("#enable").click()');
      await waitFor(() => evaluate('return (await chrome.action.getBadgeText({})) === "" && (await chrome.action.getTitle({})) === chrome.i18n.getMessage("actionEnabled");'),
        "Active extension did not clear OFF");
      assert.equal(await evaluate('return (await chrome.action.getTitle({})) === chrome.i18n.getMessage("actionEnabled");'), true);
      await waitFor(async () => newRedirectsInWindow(await sampleNow(), testWindowId).length >= 3,
        "Three new redirected tabs were not observed in the consent window");
      await sleep(600);
      const after = await sampleNow();
      // The contract is a cap per window, not a cap on other windows or
      // pre-consent startup tabs. The actual conflict window must reach 3
      // owned redirects and latch. Every newly redirected tab remains open.
      const newRedirects = after.tabs.filter(t => !baselineIds.has(t.id) && t.kind === "redirect");
      const testedRedirects = newRedirectsInWindow(after, testWindowId);
      assert.equal(testedRedirects.length, 3);
      for (const windowId of new Set(newRedirects.map(t => t.windowId))) {
        assert.ok(newRedirectsInWindow(after, windowId).length <= 3,
          `Window ${windowId} exceeded its three-new-tab limit`);
      }
      const guard = after.guards[`anchorCreation:${testWindowId}`];
      assert.equal(guard?.count, 3);
      assert.equal(guard?.blocked, true);
      const timeline = await page.evaluate("globalThis.__zeutabGuardProbe.events");
      const ownedTabIds = new Set(timeline.filter(event => event.event === "guard" &&
        event.windowId === testWindowId && Number.isInteger(event.value?.tabId))
        .map(event => event.value.tabId));
      assert.ok(testedRedirects.every(tab => ownedTabIds.has(tab.id)),
        "Redirected tabs could not be traced to owned creation reservations");
      assert.ok(baseline.tabs.every(tab => after.tabs.some(t => t.id === tab.id)),
        "Existing content was unexpectedly closed");
      console.log("ZEUTAB_REDIRECT_GUARD", JSON.stringify({
        testWindowId, preConsentRedirects: baseline.tabs.filter(t => t.kind === "redirect"),
        ownedRedirects: testedRedirects.map(t => t.id), guards: after.guards,
      }));
      // None of those pages is removed when consent is revoked.
      await waitFor(() => page.evaluate('document.querySelector("#disable")?.disabled === false'), "Disable action not ready");
      await page.evaluate('document.querySelector("#disable").click()');
      await waitFor(() => evaluate('return (await chrome.action.getBadgeText({})) === "OFF" && (await chrome.action.getTitle({})) === chrome.i18n.getMessage("actionDisabled");'),
        "Revocation did not restore OFF");
      await waitFor(() => evaluate('return Object.keys(await chrome.storage.session.get(null)).length === 0;'),
        "Revocation did not clear the creation budget");
      const revoked = await snapshot();
      const baselineAndRedirected = [...baseline.tabs, ...newRedirects];
      assert.ok(baselineAndRedirected.every(tab => revoked.tabs.some(t => t.id === tab.id)),
        "Existing or redirected content was removed on consent revocation");
    } catch (error) {
      const events = await page.evaluate("globalThis.__zeutabGuardProbe?.events ?? []").catch(() => []);
      console.log("ZEUTAB_REDIRECT_GUARD_FAILURE", JSON.stringify({ testWindowId, baseline, samples, events }));
      throw error;
    } finally { page.close(); }
  } finally { await browser.close(); }
});

test("a Chrome newtab override is bounded without closing existing content", async () => {
  const browser = await launchChromeWithExtension({
    extensionPath, workerSuffix: "/src/background.js",
    additionalExtensionPaths: [path.join(here, "fixtures/override-newtab")],
    profilePrefix: "zeutab-override-e2e-",
  });
  try {
    // A static NTP override can alter Chrome's startup timing. The service
    // worker target is ephemeral, so inspect status and grant consent through
    // the actual extension settings page, not a forced DevTools worker wake.
    const settings = await waitFor(async () =>
      (await getTargets(browser.port)).find(target =>
        target.type === "page" && target.url.startsWith("chrome-extension://") &&
        target.url.endsWith("/ui/consent.html")), "Fresh consent page did not open");
    const page = await CdpConnection.connect(settings.webSocketDebuggerUrl);
    const evaluate = (body) => page.evaluate(`(async () => { ${body} })()`);
    try {
      await waitFor(() => page.evaluate('document.querySelector("#enable")?.disabled === false'),
        "Consent page not ready");
      assert.equal(await evaluate('return (await chrome.storage.local.get("consentVersion")).consentVersion === undefined;'), true);
      await waitFor(() => evaluate('return (await chrome.action.getBadgeText({})) === "OFF" && (await chrome.action.getTitle({})) === chrome.i18n.getMessage("actionDisabled");'),
        "Fresh install was not inactive");
      const baseline = await evaluate('return (await chrome.tabs.query({})).map(t => t.id);');
      const targetIdsBeforeConsent = new Set((await getTargets(browser.port)).map(target => target.id));
      await page.evaluate('document.querySelector("#enable").click()');
      await waitFor(() => page.evaluate('document.querySelector("#disable")?.disabled === false'), "Consent not enabled");
      assert.equal(await evaluate('return (await chrome.storage.local.get("consentVersion")).consentVersion;'), 1);
      await waitFor(() => evaluate('return (await chrome.action.getBadgeText({})) === "" && (await chrome.action.getTitle({})) === chrome.i18n.getMessage("actionEnabled");'),
        "Active extension did not clear OFF");
      // Chrome may expose the native alias or the overriding extension URL.
      // Guard the test itself with a hard tab-count assertion on every sample.
      let observedOverride = false;
      let lastSize = baseline.length;
      let stableSince = Date.now();
      const deadline = Date.now() + 6000;
      do {
        const ids = await evaluate('return (await chrome.tabs.query({})).map(t => t.id);');
        assert.ok(ids.length <= baseline.length + 3, "Override triggered more than three automatic creations");
        assert.ok(baseline.every(id => ids.includes(id)), "Existing content was unexpectedly closed");
        if (lastSize !== ids.length) {
          lastSize = ids.length;
          stableSince = Date.now();
        }
        observedOverride ||= (await getTargets(browser.port)).some(target =>
          target.type === "page" && !targetIdsBeforeConsent.has(target.id) &&
          (target.url.endsWith("/override.html") ||
            target.title === "ZeuTab synthetic native override"));
        if (observedOverride && Date.now() - stableSince >= 600) break;
        await sleep(40);
      } while (Date.now() < deadline);
      assert.ok(observedOverride, "Chrome did not load a new synthetic override after consent");
      assert.ok(Date.now() - stableSince >= 600, "Tab count did not settle");
    } finally { page.close(); }
  } finally { await browser.close(); }
});
