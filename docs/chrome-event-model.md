# Chrome event model for ZeuTab

Status: production platform evidence. This document is descriptive; it separates official Chrome guarantees from empirical observations used by the v2 runtime.

## Observation environment and method

Primary automated environment on 2026-09-16:

- Google Chrome for Testing 153.0.8010.47
- Ubuntu 24.04.5 GitHub Actions runner
- headless-new mode, isolated temporary profile
- real Manifest V3 service workers

Browser-level CDP target activation/close is used for close-order characterization so those tests do not depend on extension-initiated `chrome.tabs.update()` / `chrome.tabs.remove()`. Within-window/cross-window move characterization still uses the real Tabs API because CDP exposes no tab-strip drag primitive.

The focused suite prints machine-readable traces and contains drift assertions. A future drift failure means the empirical evidence changed; it does not mean Chrome violated a documented guarantee.

## Official Chrome guarantees

### Manifest V3 service-worker lifecycle

Current Chrome Extensions documentation establishes that:

- extension service workers are loaded when needed and can be terminated when dormant;
- Chrome normally terminates a worker after roughly 30 seconds of inactivity;
- global variables are not durable state across termination;
- event listeners that must receive wake events must be registered synchronously at top level rather than after asynchronous initialization.

References:

- <https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle>
- <https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/events>

### `storage.session`

`chrome.storage.session` is in-memory extension-session storage intended to be usable by service workers. It survives service-worker termination within the extension/browser session, but it is not permanent browser state and must not be treated as authoritative live Chrome truth.

Reference:

- <https://developer.chrome.com/docs/extensions/reference/api/storage>

### Tab/window events

Chrome documents the individual meanings and payloads of:

- `tabs.onActivated(activeInfo)` — the active tab in a window changed;
- `tabs.onRemoved(tabId, removeInfo)` — a tab was removed, with `windowId` and `isWindowClosing`;
- `tabs.onCreated`, `tabs.onUpdated`, `tabs.onMoved`;
- `tabs.onDetached` / `tabs.onAttached` for cross-window movement;
- relevant window lifecycle/focus events.

References:

- <https://developer.chrome.com/docs/extensions/reference/api/tabs>
- <https://developer.chrome.com/docs/extensions/reference/api/windows>

Chrome does **not** document a general relative ordering guarantee between `onRemoved` and `onActivated`, nor a causality field explaining why an activation happened.

### Populated live windows

The Windows API supports populated window reads (`windows.get(..., { populate: true })`, `windows.getAll({ populate: true, ... })`). The populated tabs expose current `Tab.active` state. That is a live observation of the current window, not a historical record of a tab that has already been removed.

### Transient tab-edit restriction

The Tabs API documents the temporary error:

`Tabs cannot be edited right now (user may be dragging a tab).`

Chrome does not specify a universal lock duration. ZeuTab therefore uses bounded mutation retry/reconciliation and never treats retry elapsed time as close causality evidence.

## Empirical warm event ordering

Observed on Chrome 153.0.8010.47:

| Scenario | Observed sequence | Status |
| --- | --- | --- |
| Browser-close active non-anchor | `onRemoved(A)` -> `onActivated(replacement)` | empirical drift assertion |
| Browser-close background tab | `onRemoved(background)`; no activation caused by close | empirical drift assertion |
| Browser-close active New Tab | `onRemoved(anchor)` -> `onActivated(replacement)` | empirical drift assertion |
| Switch A -> B then browser-close old A | `onActivated(B)` -> `onRemoved(A)` | empirical drift assertion |
| Repeated active closes | each sample: `onRemoved` -> `onActivated` | empirical drift assertion |
| Move within window | one `onMoved` for the moved tab | event shape documented; reproduction uses API move |
| Move active tab between windows | `onDetached(moved)` -> source `onActivated(replacement)` -> `onAttached(moved)` | relative order empirical |
| Natural worker idle/wake | worker disappears after idle and a later tab event starts a fresh worker | ephemerality documented; exact event order empirical |

Five sampled active closes and five sampled switch-then-close-old sequences reproduced the respective order signatures in one characterization run. This is useful evidence, not a cross-version/platform guarantee.

## Cold-wake active-close characterization

Issue #23 adds a dedicated observer with a per-window serialized `storage.session` active hint and a natural worker-idle step.

Scenario:

1. make A active and persist A as the current active hint;
2. wait until the MV3 observer service worker naturally disappears from the DevTools target list;
3. browser-close active A while the worker is cold;
4. let `onRemoved` wake a fresh worker;
5. record both the serialized pre-activation session hint and a populated post-removal live active query;
6. record the subsequent activation event.

Observed result:

```text
cold active close:
  fresh worker
  onRemoved(A)
  live post-removal active = replacement B
  persisted pre-wake active hint = A
  onActivated(B)
```

The exact trace write order is serialized by the observer, but the important browser evidence is independent of trace persistence:

- by the time a post-removal live query runs, A no longer exists and Chrome can only expose current active B;
- the prior session hint can still say A because it was written before the worker slept;
- that hint is historical evidence, not live proof that A was active at the exact removal instant.

### Characterization synchronization boundary

The observer serializes storage writes only after their Chrome event callbacks have run. Its `flush()` helper drains writes already enqueued on that serialized chain; it cannot wait for a future Chrome callback that has not been delivered yet.

Therefore a trace containing `tabs.onRemoved(A)` and `removal.observation(A)` but no same-window `tabs.onActivated` is incomplete evidence for the cold active-close ordering assertion, not proof that activation is absent. The characterization polls within an explicit bounded timeout until removal, observation, and same-window activation evidence are all captured. Once that evidence set is complete, the existing empirical ordering assertion is evaluated unchanged. If the bound expires, the test fails with the full captured trace so a genuinely missing activation or platform drift remains visible.

This timeout is only a test-synchronization bound. It is not a Chrome causality guarantee, production grace period, or intent-classification heuristic.

### Comparison: background close

With active B and background A:

```text
onRemoved(A)
persisted active hint = B
live active = B
(no close-caused onActivated)
```

Both current live state and the persisted hint identify B, so A does not match the prior-active recovery hint.

### Comparison: switch then close old

For A active, then explicit switch to B, then close old A:

```text
onActivated(B)
onRemoved(A)
persisted active hint = B
live active = B
```

The activation is delivered first in the tested build. Because the session operations are serialized in event order, the hint advances to B before the later removal read.

## What live state can and cannot prove

After removed A is gone, populated live Chrome state can prove:

- whether the window still exists;
- its current window type;
- current tab identities/order/URLs;
- which surviving tab is currently active.

It cannot prove:

- that removed A had been active immediately before removal;
- whether the current activation of B was Chrome's replacement selection or a user's earlier switch;
- a cross-version causal ordering between `onRemoved` and `onActivated`.

`storage.session` can preserve the last persisted active id across service-worker termination, but it can only **hint** at historical identity. It cannot elevate itself above current Chrome state or justify destructive structural actions by itself.

## Architecture implications

The production v2 policy therefore is:

1. keep top-level listener registration synchronous;
2. treat live Chrome as structural/window-type authority;
3. keep the pure structural snapshot free of active identity;
4. obtain bootstrap active identity separately from the same populated live-window observation;
5. use `storage.session` only as restart recovery evidence;
6. send a matching cold-removal hint to the `WindowController`, never directly to focus logic;
7. use no timeout/grace-period classifier;
8. preserve newer distinguishable activation evidence;
9. document the residual ambiguity rather than asserting empirical order as a Chrome guarantee.

ADR 0008 records the chosen cold-recovery policy.

## Unsafe assumptions

Do not assume:

- active close always delivers removal before activation on every Chrome/platform;
- activation before removal always proves a human switch;
- any millisecond threshold separates those histories;
- post-removal live state can reconstruct the removed tab's `active` bit;
- a session hint is authoritative live state;
- API-driven tab movement reproduces every timing property of a human tab-strip drag;
- one window-focus order applies on all OS/window managers.

## Browser restart, session restore, and tab reopen characterization

Observed on Google Chrome for Testing `159.0.8154.6` on 2026-12-30 (headless-new, isolated profile, `e2e/chrome-session-restore-characterization.e2e.test.mjs`):

| Scenario | Observed `tabs.onCreated` payload | `wouldMatchFreshRule` (`url === "" && isNewTabUrl(pendingUrl)`) | Navigation history retained |
| --- | --- | --- | --- |
| Fresh New Tab positive control (`chrome.tabs.create`) | `url: ""`, `pendingUrl: "chrome://newtab/"`, `status: "loading"` | `true` | N/A (fresh birth) |
| Browser restart with `session.restore_on_startup: 1` | no `tabs.onCreated` captured by observer (`startupEventCount: 0`, `createdTabs: []`); restored tabs observed via `chrome.tabs.query({})` | `false` (none matched) | Yes (`seed -> chrome://new-tab-page/ -> page-b`, index `1` of `3`) |
| `Ctrl+Shift+T` (`Input.dispatchKeyEvent`, `modifiers: 10`) | `url: "chrome://newtab/"`, `pendingUrl: "chrome://newtab/"`, `status: "loading"` | `false` | Yes (`seed -> chrome://new-tab-page/ -> page-b`, index `1` of `3`) |
| `chrome.sessions.restore()` | `url: "chrome://newtab/"`, `pendingUrl: "chrome://newtab/"`, `status: "loading"` | `false` | Yes (`seed -> chrome://new-tab-page/ -> page-b`, index `1` of `3`) |

All three non-fresh paths (`restore_on_startup: 1`, `Ctrl+Shift+T`, and `chrome.sessions.restore()`) remained protected by `src/anchor-provenance.ts` because Chrome did not present them as empty-`url` uncommitted New Tab births. These observations are empirical evidence for the tested Chrome version and headless-new environment, not a cross-version Chrome platform guarantee. Note that `e2e/session-restore-guard.e2e.test.mjs` separately verifies real ZeuTab behavior across restart and `chrome.sessions.restore()`.

## Reproduction

Run the focused real-Chrome characterization:

```bash
CHROME_PATH=/path/to/chrome npm run test:event-model
```

This runs all four characterization suites:

- `e2e/chrome-worker-harness-characterization.e2e.test.mjs`
- `e2e/chrome-event-characterization.e2e.test.mjs`
- `e2e/chrome-cold-wake-characterization.e2e.test.mjs`
- `e2e/chrome-session-restore-characterization.e2e.test.mjs`

The full real-Chrome suite is:

```bash
CHROME_PATH=/path/to/chrome npm run test:e2e
```

The product E2E suite separately exercises the actual compiled production `dist/src/background.js` (or `ZEUTAB_EXTENSION_PATH`), including browser-level close behavior, a naturally-idled cold-wake active close, redirect/override creation guards (`e2e/anchor-creation-guard.e2e.test.mjs`), and browser restart / `chrome.sessions.restore()` preservation (`e2e/session-restore-guard.e2e.test.mjs`).

## Remaining platform uncertainty

- Relative tab-event ordering remains undocumented and may change by Chrome version/platform/path.
- A matching session hint cannot mathematically prove pre-removal causality.
- A user action occurring in an indistinguishable interval can still create ambiguity; ZeuTab prefers explicit newer evidence when it can be observed and does not add timing heuristics.
- Manual headed tab-strip drag timing remains only partially characterized because CI lacks a physical drag primitive.
- Window-focus ordering can vary by OS/window manager.

Future conflicting observations must be recorded as new evidence and reviewed against ADR 0008 rather than hidden by increasing a timeout.
