# Changelog

## Unreleased

## 1.2.3 · 2026-12-25

- Stop repeated automated New Tab creation after three consecutive automated creation attempts without foreground interaction (for example, when competing extensions redirect or override background New Tabs), retaining the per-window limit across service-worker restarts and extension-owned native duplicate cleanup.
- Show an OFF toolbar badge and a localized action title until local consent is enabled.
- Ignore popup window creation events; ZeuTab continues to manage normal windows only.
- Add regression tests for Chrome 115 and current stable Chrome, including native New Tab overrides and consent revocation.

No new permissions or runtime dependencies.

## 1.2.2 · 2026-12-23

- Respect newer tab selections when retrying a rejected activation; revalidate the retry target without adding reads to the initial focus path.
- Initialize healthy windows independently and recover incomplete discovery within a bounded retry budget.
- Preserve fresh bootstrap evidence against stale session hints, and avoid creating duplicate New Tabs when an anchor appears during a drag lock.
- Simplify English and Turkish consent information, explain the browsing-history permission warning and withdrawal limits, handle loading and error states accurately, and improve language accessibility.
- Add regression tests and diagnostic event tracing for the real-Chrome metadata performance test while retaining its zero-read requirement.

- Defer `storage.session` active-tab recovery hint writes on `tabs.onActivated` until the window is verified as `normal`, and cache confirmed non-normal window IDs for the active worker lifetime to avoid repeated bootstrap queries.
- Localize the privacy policy link on the consent page so it follows the active extension locale (`en` → `/privacy/`, `tr` → `/tr/privacy/`).

## 1.2.1 · 2026-12-22

- Extend the bounded retry budget for moving the rightmost New Tab anchor back into place after longer Chrome tab-drag edit conflicts (up to 21 attempts per round, rechecking the window and anchor on each attempt).

## 1.2.0 — [Chrome Web Store](https://chromewebstore.google.com/detail/zeutab/ledajppmmfoidadoeiemakaahiecabdc) · 2026-12-22

- Reimplemented the extension's runtime in strict TypeScript, with native ES modules, no runtime npm dependencies, and a per-window controller.
- Added explicit local consent and withdrawal controls; regular windows only, with Incognito excluded in the manifest.
- Preserve New Tabs with unknown or possible Back/Forward history, including tabs reached by going Back; only positively identified fresh duplicates may be removed.
- Preserve pinned, grouped and Split View tabs; handle tab replacement and cross-window movement conservatively.
- Reduce unnecessary populated-window reads for harmless content-tab metadata updates while retaining the structural and focus paths.
- Qualify the actual extension ZIP on Chrome 115 and current stable Chrome, with deterministic packaging and version consistency checks.
