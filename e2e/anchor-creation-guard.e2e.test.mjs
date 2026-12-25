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
    try {
      await waitFor(() => page.evaluate('document.querySelector("#enable")?.disabled === false'), "Consent page not ready");
      await page.evaluate('document.querySelector("#enable").click()');
      await waitFor(() => evaluate('return (await chrome.action.getBadgeText({})) === "" && (await chrome.action.getTitle({})) === chrome.i18n.getMessage("actionEnabled");'),
        "Active extension did not clear OFF");
      assert.equal(await evaluate('return (await chrome.action.getTitle({})) === chrome.i18n.getMessage("actionEnabled");'), true);
      const readRedirects = () => evaluate('return (await chrome.tabs.query({})).filter(t => t.url?.endsWith("/redirected.html")).length;');
      await waitFor(async () => await readRedirects() >= 3, "Three redirected tabs were not observed");
      await sleep(600);
      assert.equal(await readRedirects(), 3);
      assert.equal(await evaluate(`const state = await chrome.storage.session.get(null);
        return Object.entries(state).some(([key, value]) => key.startsWith("anchorCreation:") && value.count === 3 && value.blocked === true);`), true);
      // None of those pages is removed when consent is revoked.
      await waitFor(() => page.evaluate('document.querySelector("#disable")?.disabled === false'), "Disable action not ready");
      await page.evaluate('document.querySelector("#disable").click()');
      await waitFor(() => evaluate('return (await chrome.action.getBadgeText({})) === "OFF" && (await chrome.action.getTitle({})) === chrome.i18n.getMessage("actionDisabled");'),
        "Revocation did not restore OFF");
      await waitFor(() => evaluate('return Object.keys(await chrome.storage.session.get(null)).length === 0;'),
        "Revocation did not clear the creation budget");
      assert.equal(await readRedirects(), 3);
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
