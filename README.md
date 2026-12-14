# ZeuTab

> Keeps exactly one Chrome New Tab ready at the far right of every normal window.

<!--
  TODO: Bir sekme kapatma / anchor'ın sağa kayma anını kaydedip buraya ekle.
  ![demo](docs/demo.gif)
-->

## What it does

ZeuTab runs silently in the background and maintains one real `chrome://newtab/` tab
as the rightmost tab of every normal Chrome window.

### Behavior contract

- Every normal window should have exactly one New Tab anchor.
- The anchor should always be the rightmost tab.
- If multiple New Tab anchors exist, ZeuTab keeps the rightmost one and closes the rest.
- If the anchor is moved left, ZeuTab moves it back to the far right.
- If the anchor is used to navigate somewhere, ZeuTab creates a fresh New Tab anchor.
- If the active tab is closed, ZeuTab immediately activates the New Tab anchor. No debounce, delayed reconciliation, or storage lookup may precede the normal hot-path focus handoff.
- Closing a background tab must not change focus.
- Moving tabs between windows must reconcile both the old and new windows.
- Browser/extension/service-worker startup must rebuild state and reconcile already-open windows.

No configuration. No popup. No custom New Tab replacement.

## Features

- Exactly one New Tab anchor per normal window
- Anchor automatically kept at the far right
- Immediate active-tab close handoff to the anchor
- Startup and cross-window reconciliation
- Zero-config background behavior
- Localised in English and Turkish

## Permissions

- `tabs` — used locally to identify Chrome New Tab pages and manage tab position/focus.
- `storage` — used only with `storage.session` as recovery state for MV3 service-worker restarts. Normal focus handoffs use in-memory state and do not wait on storage.

ZeuTab does not store browsing history or transmit tab data.

## Architecture

| File | Role |
| --- | --- |
| `src/background.js` | Manifest V3 entry point; synchronously registers Chrome listeners and routes events to the production runtime |
| `src/window-controller-runtime.js` | Per-window controller registry, live-window verification, bootstrap, lifecycle routing, and session-hint integration |
| `src/window-controller.js` | Production coordination owner for one verified normal Chrome window |
| `src/window-controller-contract.js` | Pure transition-policy source for controller state, normalized events, and effect intents |
| `src/window-controller-effects.js` | Executes controller effects while enforcing ownership and bounded recovery |
| `src/reconcile-plan.js` | Pure structural-policy source for anchor creation, duplicate cleanup, and rightmost placement |
| `src/chrome-adapter.js` | Chrome API boundary for validated reads and semantic tab mutations |
| `src/tab-mutation-policy.js` | Canonical `MutationOutcomeKind` vocabulary and bounded transient-edit retry policy |
| `src/window-controller-session.js` | Serialized `storage.session` recovery-hint store |
| `src/anchor.js` | `isAnchorTab()` predicate for Chrome New Tab classification, including navigation transitions |
| `src/constants.js` | Shared Chrome New Tab and normal-window constants |

The production architecture, lifecycle boundaries, and platform evidence are documented in `docs/architecture.md`, `docs/window-controller-contract.md`, `docs/chrome-event-model.md`, and `docs/adr/`.

## Development setup

```bash
npm install
npm test
npm run lint
npm run test:event-model
npm run test:product-e2e
npm run test:release-artifact
npm run format
npm run package
```

`npm test` runs the Jest unit/generated suites. The pure reconciliation planner tests do not require Chrome mocks.

`npm run test:event-model` runs the focused real-Chrome event-characterization/drift suite. `npm run test:product-e2e` runs ZeuTab's product behavior-contract E2E through the production `src/background.js` entry point from the repository tree. `npm run test:release-artifact` first creates `zeutab.zip`, validates that its exact file set and bytes match the production paths at Git `HEAD`, extracts it to an isolated temporary directory, and reruns the same real-Chrome product E2E against that extracted release root. CI keeps source-tree and packaged-artifact qualification separate so the latter cannot silently fall back to repository runtime files. `npm run test:e2e` remains an aggregate developer command that runs every real-Chrome E2E file.

Set `CHROME_PATH` if Chrome is not available as `google-chrome` on your system.

### Loading the extension locally

1. Open `chrome://extensions`
2. Enable **Developer mode**
3. Click **Load unpacked** and select this folder
4. Open any normal window and verify that exactly one New Tab stays at the far right

## License

MIT — see [LICENSE](LICENSE)
