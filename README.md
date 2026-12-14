# ZeuTab

A tiny, privacy-focused Chrome extension that keeps a real New Tab ready at the far right of every normal browser window.

[![CI](https://github.com/ZeuLeg/ZeuTab/actions/workflows/ci.yml/badge.svg)](https://github.com/ZeuLeg/ZeuTab/actions/workflows/ci.yml)

[Website](https://zeutab.zeuleg.dev/) · [Privacy policy](https://zeutab.zeuleg.dev/privacy/) · [Report a bug](https://github.com/ZeuLeg/ZeuTab/issues) · [Türkçe](README.tr.md)

## Why ZeuTab?

If you prefer to start your next task from a fresh tab instead of returning to an older page, ZeuTab keeps that tab ready for you.

- Keep one native Chrome New Tab at the far right of each normal window.
- Use that tab to navigate anywhere; a new anchor is created automatically.
- Close an active tab to return to the New Tab anchor.
- Close background tabs without changing focus.
- Automatically reconcile tabs after window moves and browser restarts.

ZeuTab deliberately removes duplicate native New Tabs. It does not replace the New Tab page, add a popup, or require configuration. It is designed for users who want this specific browsing workflow.

## Install from source

ZeuTab targets desktop Google Chrome (Manifest V3). Other Chromium browsers have not been qualified.

1. [Download the source ZIP](https://github.com/ZeuLeg/ZeuTab/archive/refs/heads/main.zip) and extract it, or clone this repository.
2. Open `chrome://extensions`.
3. Enable **Developer mode**, choose **Load unpacked**, and select the extracted folder containing `manifest.json`.
4. Open a normal Chrome window and try navigating from the rightmost New Tab or closing an active tab.

No Node.js, build step, or account is required to run the unpacked extension. To disable or remove it, use Chrome's extensions page. Unpacked installations must be updated manually.

## Privacy and permissions

ZeuTab runs locally and has no runtime npm dependencies, analytics, remote code, or external service requirement.

| Permission | Why it is needed |
| --- | --- |
| `tabs` | Identify native New Tabs and manage their position and focus. Chrome may display a broad browsing-history permission warning. |
| `storage` | Keep temporary numeric tab/window recovery hints in `storage.session` across service-worker restarts. |

ZeuTab does not persist browsing history or transmit tab data. Read the [privacy policy](https://zeutab.zeuleg.dev/privacy/) for details.

## Development

Use Node.js 24 (the CI version) and npm. A desktop Chrome executable is needed for real-browser tests.

```bash
git clone https://github.com/ZeuLeg/ZeuTab.git
cd ZeuTab
npm ci
npm run check:icons
npm run lint
npm test
```

For browser and release verification:

```bash
npm run test:event-model
npm run test:product-e2e
npm run test:release-artifact
```

Set `CHROME_PATH` if Chrome is not available as `google-chrome`. Run the release-artifact test from a committed Git tree: it builds and checks the exact packaged files from `HEAD`, then runs product E2E against the extracted package. `npm run package` creates `zeutab.zip`.

The runtime uses a per-window controller, pure state transitions and reconciliation policy, and a Chrome API adapter. It treats browser state as authoritative and uses session storage only for recovery hints.

- [Behavior contract](docs/behavior-contract.md)
- [Architecture](docs/architecture.md)
- [Controller contract](docs/window-controller-contract.md)
- [Chrome event model](docs/chrome-event-model.md)
- [Testing strategy](docs/testing-strategy.md)
- [Architecture decisions](docs/adr/)

## Feedback and contributions

Bug reports and reproducible examples are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for test expectations and [SECURITY.md](SECURITY.md) for private security reporting.

## License

[MIT](LICENSE).
