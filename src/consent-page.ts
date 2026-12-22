import { CONSENT_KEY, CONSENT_VERSION, hasConsent } from "./consent.js";

const message = (key: string) => chrome.i18n.getMessage(key);
document.documentElement.lang = chrome.i18n.getUILanguage();
document.querySelectorAll<HTMLElement>("[data-message]").forEach((element) => {
  const key = element.dataset["message"];
  if (key) element.textContent = message(key);
});

// If required markup is missing, fail before wiring consent controls.
function requireElement<T extends HTMLElement>(id: string, type: new () => T): T {
  const element = document.getElementById(id);
  if (!(element instanceof type)) {
    throw new Error(`Missing or invalid consent element: ${id}`);
  }
  return element;
}

const privacy = requireElement("privacy", HTMLAnchorElement);
const privacyUrl = message("consentPrivacyUrl");
if (privacyUrl.startsWith("https://zeutab.zeuleg.dev/")) {
  privacy.href = privacyUrl;
}
const enable = requireElement("enable", HTMLButtonElement);
const disable = requireElement("disable", HTMLButtonElement);
const status = requireElement("status", HTMLElement);
const error = requireElement("error", HTMLElement);
let busy = true;
let granted = false;
let revision = 0;

function render() {
  status.textContent = message(granted ? "consentEnabled" : "consentDisabled");
  enable.disabled = busy || granted;
  disable.disabled = busy || !granted;
}

async function readState() {
  const observedRevision = revision;
  try {
    const values = await chrome.storage.local.get(CONSENT_KEY);
    if (observedRevision === revision) granted = hasConsent(values[CONSENT_KEY]);
    error.hidden = true;
    busy = false;
  } catch {
    error.hidden = false;
    busy = true;
  }
  render();
}

async function updateConsent(value: boolean) {
  busy = true;
  error.hidden = true;
  render();
  try {
    if (value) await chrome.storage.local.set({ [CONSENT_KEY]: CONSENT_VERSION });
    else await chrome.storage.local.remove(CONSENT_KEY);
    await readState();
  } catch {
    error.hidden = false;
    busy = false;
    render();
  }
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && Object.hasOwn(changes, CONSENT_KEY)) {
    revision++;
    granted = hasConsent(changes[CONSENT_KEY]?.newValue);
    render();
  }
});
enable.addEventListener("click", () => void updateConsent(true));
disable.addEventListener("click", () => void updateConsent(false));
void readState();
