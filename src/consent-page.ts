/// <reference lib="dom" />

import { CONSENT_KEY, CONSENT_VERSION, hasConsent } from "./consent.js";

const message = (key: string) => chrome.i18n.getMessage(key);
document.documentElement.lang = chrome.i18n.getUILanguage();
document.querySelectorAll<HTMLElement>("[data-message]").forEach((element) => {
  element.textContent = message(element.dataset.message!);
});

const enable = document.querySelector<HTMLButtonElement>("#enable")!;
const disable = document.querySelector<HTMLButtonElement>("#disable")!;
const status = document.querySelector<HTMLElement>("#status")!;
const error = document.querySelector<HTMLElement>("#error")!;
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
