# ZeuTab

Keep Chrome’s own New Tab page ready at the far right of every regular window.

[![Install from the Chrome Web Store](docs/install-en.svg)](https://chromewebstore.google.com/detail/zeutab/ledajppmmfoidadoeiemakaahiecabdc)

[Website](https://zeutab.zeuleg.dev/) · [Privacy policy](https://zeutab.zeuleg.dev/privacy/) · [Report a bug](https://github.com/ZeuLeg/ZeuTab/issues) · [Türkçe](README.tr.md)

[![Chrome Web Store version](https://img.shields.io/chrome-web-store/v/ledajppmmfoidadoeiemakaahiecabdc?label=version)](https://chromewebstore.google.com/detail/zeutab/ledajppmmfoidadoeiemakaahiecabdc) [![CI](https://github.com/ZeuLeg/ZeuTab/actions/workflows/ci.yml/badge.svg)](https://github.com/ZeuLeg/ZeuTab/actions/workflows/ci.yml)
<!-- Enable once the store reports a user count.
[![Chrome Web Store users](https://img.shields.io/chrome-web-store/users/ledajppmmfoidadoeiemakaahiecabdc?label=users)](https://chromewebstore.google.com/detail/zeutab/ledajppmmfoidadoeiemakaahiecabdc)
-->

Choose **Add to Chrome** on desktop, then **Enable ZeuTab** on the welcome screen to start automatic tab management. You can withdraw consent at any time from the extension icon.

![Opening a site in the rightmost New Tab creates another New Tab. Closing the site returns focus to it.](docs/zeutab-demo.svg)

## Why ZeuTab?

If you prefer to start your next task from a fresh tab instead of returning to an older page, ZeuTab keeps that tab ready for you.

- Keep one native Chrome New Tab at the far right of each normal window.
- Use that tab to navigate anywhere; a new anchor is created automatically.
- When you close the active tab, ZeuTab returns focus to the New Tab when Chrome allows it safely.
- Close background tabs without changing focus.
- Automatically reconcile tabs after window moves and browser restarts.

ZeuTab closes duplicate unpinned, ungrouped native New Tabs outside Split View only when it has evidence that they are fresh. Returning to a New Tab can make it the new rightmost anchor without losing Forward history. Other New Tabs whose history is unknown or potentially nonempty, as well as pinned, grouped and Split View tabs, are preserved. Freshness evidence is kept only in the current service worker’s memory; existing New Tabs may remain open after the worker restarts or consent is re-enabled. It does not replace the New Tab page. It stays inactive until you explicitly enable it in its consent settings. It is designed for users who want this specific browsing workflow.

## Build from source (developers)

ZeuTab targets desktop Google Chrome 115 or later (Manifest V3). Keep Chrome updated to the latest stable release. Other Chromium browsers have not been qualified. CI checks both Chrome 115 and current stable using Chrome for Testing.

1. [Download the source ZIP](https://github.com/ZeuLeg/ZeuTab/archive/refs/heads/main.zip) and extract it, or clone this repository.
2. With Node.js 24 and npm installed, run `npm ci` then `npm run build` from the source directory.
3. Open `chrome://extensions`.
4. Enable **Developer mode**, choose **Load unpacked**, and select the generated `dist/` folder (not the source directory).
5. Read the initial consent screen and choose **Enable ZeuTab** if you want automatic tab management. The toolbar button also opens these settings.
6. Open a normal Chrome window and try navigating from the rightmost New Tab or closing an active tab.

Node.js is needed only to build from TypeScript source. The compiled extension runs directly in Chrome without Node.js, npm, or an account. Withdraw consent from ZeuTab’s settings at any time. To remove the browser-level permission, disable or uninstall the extension in Chrome’s extensions page. Unpacked installations must be updated manually.

## Privacy and permissions

ZeuTab runs locally and has no runtime npm dependencies, analytics, remote code, or external service requirement.

| Permission | Why it is needed |
| --- | --- |
| `tabs` | Inspect current tab URLs and pending URLs locally to identify native New Tabs; manage anchor position and focus across normal windows. Chrome may display a broad browsing-history permission warning. |
| `storage` | Keep the local consent version and onboarding flag in `storage.local`, and temporary numeric tab/window recovery hints plus per-window safety-limit counts/flags for consecutive automated creation attempts without foreground interaction in `storage.session` across service-worker restarts. |

Before consent, ZeuTab does not inspect tab event payloads or query/mutate tabs. Withdrawing consent stops new operations once the worker observes the change, discards controllers, and requests deletion of session hints. Operations already dispatched to Chrome may complete. The required Chrome permission itself remains granted while the extension is installed and enabled. ZeuTab runs only in regular, non-incognito windows. Chrome's manifest explicitly prevents enabling it in Incognito mode. ZeuTab does not persist browsing history or transmit tab data. Read the [privacy policy](https://zeutab.zeuleg.dev/privacy/) for details.

## Development

Use Node.js 24 (the CI version) and npm. A desktop Chrome executable is needed for real-browser tests.

```bash
git clone https://github.com/ZeuLeg/ZeuTab.git
cd ZeuTab
npm ci
npm run check:icons
npm audit --audit-level=moderate
npm run lint
npm run typecheck
npm test
```

For browser and release verification:

```bash
npm run test:event-model
npm run test:product-e2e
npm run test:release-artifact
```

Set `CHROME_PATH` if Chrome is not available as `google-chrome`. The release-artifact test rebuilds from the current checkout, verifies the exact compiled runtime and source assets, then runs product E2E against the extracted package. CI runs this from the checked-out commit. `npm run package` creates `zeutab.zip`; `npm run build` creates the unpacked extension in `dist/`. Neither generated output is committed.

The production source is strict TypeScript, compiled by `tsc` to native JavaScript modules without a bundler or runtime npm dependencies. The service worker and consent page are checked separately against WebWorker and DOM globals; both use the same stricter compiler options. Unit tests use Vitest against the compiled modules; real-Chrome tests use the Node.js test runner. Dependabot checks npm and GitHub Actions weekly, and CI rejects known moderate or higher dependency advisories.

The runtime uses a per-window controller, pure state transitions and reconciliation policy, and a Chrome API adapter. It treats browser state as authoritative and uses session storage only for recovery hints.

- [Behavior contract](docs/behavior-contract.md)
- [Architecture](docs/architecture.md)
- [Controller contract](docs/window-controller-contract.md)
- [Chrome event model](docs/chrome-event-model.md)
- [Testing strategy](docs/testing-strategy.md)
- [Architecture decisions](docs/adr/)

## Feedback and contributions

[Compare the store download with a local build](docs/verify-store.md) · [Send feedback or suggest an improvement](https://github.com/ZeuLeg/ZeuTab/issues/new/choose)

Bug reports and reproducible examples are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for test expectations and [SECURITY.md](SECURITY.md) for private security reporting.

## License

[MIT](LICENSE).
