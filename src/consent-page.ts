import { CONSENT_KEY, CONSENT_VERSION, hasConsent } from "./consent.js";

const message = (key: string) => chrome.i18n.getMessage(key);
// The resolved message locale follows Chrome's extension fallback, which can
// differ from the browser UI language.
document.documentElement.lang = message("consentLanguage") === "tr" ? "tr" : "en";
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
const retry = requireElement("retry", HTMLButtonElement);
const status = requireElement("status", HTMLElement);
const error = requireElement("error", HTMLElement);
type Phase = "loading" | "saving" | "ready" | "error";
let phase: Phase = "loading";
let granted = false;
let revision = 0;

function render() {
  const key =
    phase === "loading"
      ? "consentLoading"
      : phase === "saving"
        ? "consentSaving"
        : phase === "error"
          ? "consentUnknown"
          : granted ? "consentEnabled" : "consentDisabled";
  status.textContent = message(key);
  enable.disabled = phase !== "ready" || granted;
  disable.disabled = phase !== "ready" || !granted;
  retry.hidden = phase !== "error";
  error.hidden = phase !== "error";
}

async function readState() {
  phase = "loading";
  render();
  const observedRevision = revision;
  try {
    const values = await chrome.storage.local.get(CONSENT_KEY);
    if (observedRevision === revision) granted = hasConsent(values[CONSENT_KEY]);
    phase = "ready";
  } catch {
    // A failed read cannot establish whether consent is on or off.
    phase = "error";
  }
  render();
}

async function updateConsent(value: boolean) {
  if (phase !== "ready" || granted === value) return;
  phase = "saving";
  render();
  try {
    if (value) await chrome.storage.local.set({ [CONSENT_KEY]: CONSENT_VERSION });
    else await chrome.storage.local.remove(CONSENT_KEY);
    await readState();
  } catch {
    // A failed write may leave the stored preference unknown. Verify it before
    // offering either change again.
    phase = "error";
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
retry.addEventListener("click", () => {
  if (phase === "error") void readState();
});
void readState();
