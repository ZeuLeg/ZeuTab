# ZeuTab v2 Architecture

## Status

The v2 `WindowController` architecture is the production runtime as of Issue #23.

Current state:

- real-Chrome event characterization records the guarantee/evidence boundary,
- the pure reconciliation planner and deterministic test foundation are production dependencies,
- the Chrome adapter and bounded semantic mutation policy are production dependencies,
- the `WindowController` executable contract, effect runner, adversarial hardening, registry/runtime, and restart-safe bootstrap are wired through `src/background.ts`,
- one verified normal Chrome window maps to one production `WindowController`,
- the unreachable pre-cutover distributed coordination runtime was removed in Issue #27 after dependency and coverage audits confirmed that the production `WindowController` path preserves its product-contract coverage.

The detailed controller specification is in `docs/window-controller-contract.md`. ADRs 0005–0009 record controller ownership, production effects, adversarial ownership hardening, runtime cutover/cold-wake recovery, and removed-window terminality.

## Design goals

- Preserve `docs/behavior-contract.md`.
- Make event ordering and race behavior understandable per Chrome window.
- Keep active-close focus latency minimal.
- Treat Manifest V3 service-worker restart as a normal lifecycle condition.
- Keep Chrome-specific reads, mutation validation, retry/error semantics behind the adapter boundary.
- Keep domain decisions deterministic and testable without Chrome.
- Maintain one coordination/mutation owner per normal window.

## High-level design

```text
Chrome events
    |
    v
background.js (synchronous listener registration)
    |
    v
WindowControllerRuntime
    |
    +---- provisional/verified registry record for window A
    |          |
    |          +---- WindowController(A)
    |
    +---- provisional/verified registry record for window B
               |
               +---- WindowController(B)

WindowController
    +--> pure controller transition contract
    +--> effect runner
             +--> Chrome adapter / mutation policy
             +--> pure reconciliation planner

WindowControllerRuntime
    +--> storage.session recovery-hint store
    +--> validated bootstrap reads through Chrome adapter
```

## One coordination owner per normal window

`WindowController` is the single owner of runtime coordination state for one verified normal Chrome window.

The production runtime does not recreate the pre-cutover focus barriers, reconciliation lock maps, activation-check timers, pending-sync maps, or a second domain state machine around the controller.

Controller-owned state includes:

- lifecycle phase (`unseeded`, `ready`, `closed`),
- trusted active tab id or unknown,
- trusted anchor tab id or unknown,
- monotonic browser-event and activation revisions,
- monotonic async operation ids,
- one focus operation plus at most one latest pending focus intent,
- one reconciliation dirty bit plus at most one reconciliation operation,
- one narrowly scoped unresolved cold-removal recovery candidate while restart identity is being recovered.

The registry/runtime owns only lifecycle/routing facts needed to locate or validate a controller. Pure planning and Chrome effects remain outside the registry.

## Components

### `background.js`

Thin Manifest V3 entry point.

It synchronously registers all production Chrome listeners during module evaluation (filtering `windows.onCreated` to `{ windowTypes: ["normal"] }`), then routes callback payloads through the consent gate to `WindowControllerRuntime`. `WindowControllerRuntime` is the only production event-routing and coordination path.

It also serializes toolbar badge/title status updates (`actionUpdates`) so an older consent generation cannot leave a stale indicator, opens the consent page on `install`/unonboarded `update` or toolbar click, and starts asynchronous bootstrap only after listener registration. Repeated startup/install/bootstrap requests are coalesced within one worker lifetime.

### `consent.js` and `consent-page.js`

`consent.js` manages explicit local consent (`CONSENT_KEY = "consentVersion"`, `CONSENT_VERSION = 1`, `ONBOARDING_KEY = "onboardingShown"`) and wraps the runtime in `createConsentGate()`. Until consent matches `CONSENT_VERSION`, event payloads are not inspected or forwarded and `chrome.storage.session` is cleared. Withdrawing consent invalidates the active generation, drains pending session writes, and clears `storage.session`.

`consent-page.js` drives `ui/consent.html` (the extension options UI) with localized `_locales/*/messages.json` strings and local enable/disable controls.

### `anchor.js` and `anchor-provenance.js`

`anchor.js` defines anchor eligibility: unpinned, ungrouped, outside Split View (`splitViewId` when exposed on Chrome 140+), and pointing at a native Chrome New Tab URL without pending non-NTP navigation.

`anchor-provenance.js` tracks worker-local, non-persisted numeric tab IDs for affirmative freshness (`removable`) and active-returning preference (`preferred`). Only newly observed uncommitted NTP births or adapter-created anchors are eligible for destructive cleanup; any non-NTP navigation or user organization permanently disqualifies freshness for that runtime.

### `window-controller-runtime.js`

Production registry, lifecycle, normalization, and bootstrap boundary.

Responsibilities:

- create one controller record per encountered window id,
- allow an unseeded provisional controller to record events while window type is unknown,
- prevent provisional controllers from mutating Chrome before live `normal` verification,
- route normalized tab/window events,
- skip populated window reads for isolated metadata-only updates (`NON_STRUCTURAL_UPDATE_KEYS`: `title`, `favIconUrl`, `audible`, `mutedInfo`, `autoDiscardable`) on known non-anchor tabs in settled windows,
- validate new windows through the adapter,
- seed controllers from populated live bootstrap observations (with bounded automatic discovery retries: `MAX_AUTOMATIC_BOOTSTRAP_RETRIES = 2`),
- preserve revision-aware bootstrap when events arrive during reads,
- destroy registry/controller ownership deterministically on window removal,
- route detach and attach independently to source/destination controllers,
- read/write lower-authority session recovery hints without making focus decisions itself.

A provisional controller is not considered an active production owner until its live window type is verified as `normal`. Because an `unseeded` controller emits no mutation effects, events can be recorded without granting mutation authority prematurely.

### Event normalization

Controller-facing Chrome event families are:

```text
TabActivated
TabRemoved
TabReplaced
TabCreated
TabUpdated(anchorStatus)
TabMoved
TabDetached
TabAttached
WindowRemoved
```

Bootstrap and async effect completion are normalized separately. `ColdRemovalHint` is a recovery input, not a Chrome causal label.

The router does not manufacture fields such as `wasActiveClose` or `wasUserSwitch`, and it does not use timeouts as causality evidence.

### `window-controller-contract.js`

Pure executable specification:

```text
state + normalized event
    ->
new state + Chrome-free effect intents
```

Effects are:

```text
FocusKnownAnchor
RecoverFocusedAnchor
RunReconciliation
ScheduleReconciliation
```

The contract imports the canonical production mutation vocabulary from `src/tab-mutation-policy.ts`; there is no controller-specific outcome enum.

Cold-wake recovery is also explicit in this contract. If a fresh controller receives a remove before active identity has been recovered, it may hold one unresolved removal candidate. A matching lower-authority session hint can confirm that candidate only after live window verification. The controller, not the router, decides whether ordinary focus recovery is emitted.

### `window-controller.js`

Production per-window coordinator.

Responsibilities:

- reduce normalized events deterministically,
- keep trusted active/anchor knowledge,
- dispatch focus effects immediately when justified,
- let confidently required focus supersede ordinary reconciliation ownership,
- coalesce structural reconciliation,
- reject stale async completions by operation/revision,
- consume adapter semantic outcomes,
- rebuild safely after service-worker state loss.

Operation ownership is a controller concept. The effect runner verifies ownership before mutations and between multi-step reconciliation calls. Already-dispatched adapter retry attempts are not cancellable; stale completions are ignored and later reconciliation repairs state.

### `window-controller-effects.js`

Chrome-effect executor for one controller.

It does not decide event causality or duplicate structural policy. It executes controller effects, delegates structural decisions to `planReconciliation`, calls the adapter, and reports canonical semantic completion events back to the controller.

### `reconcile-plan.js`

Pure structural-policy source. Input remains:

```text
windowType
tabs[]:
  id
  index
  isAnchor
  removable?
  preferred?
```

The planner snapshot intentionally contains neither `windowId` nor active-tab identity.

Plans are:

```text
NoOp
CreateAnchor(position: rightmost)
RemoveDuplicateAnchors(survivorTabId, duplicateTabIds)
MoveAnchorRight(survivorTabId)
RemoveDuplicatesThenMove(survivorTabId, duplicateTabIds)
```

Survivor selection prefers `preferred` (retained active returning New Tabs), then any `retained` (`removable !== true`) anchor, using the rightmost candidate to break ties. Only duplicate anchors with `removable === true` are removed. Non-normal windows produce no structural mutation plan.

### `chrome-adapter.js`

Production Chrome boundary.

Structural API:

```text
readWindowSnapshot(windowId)
readTabAnchorStatus(tabId)
readNormalWindowSnapshots()
```

Bootstrap API:

```text
readWindowBootstrap(windowId)
readNormalWindowBootstraps()
```

Mutation API:

```text
createRightmostAnchor(windowId, { active })
activateTab(windowId, tabId)
moveTabRight(windowId, tabId)
removeTabs(windowId, tabIds)
removeOrphanedAnchor(windowId, anchorId)
```

#### Structural snapshot boundary

`normalizeWindowSnapshot()` remains the pure reconciliation contract. Bootstrap does not add active identity to that snapshot.

#### Bootstrap boundary

`normalizeWindowBootstrap()` consumes one populated live `chrome.windows.Window` observation and returns the structural snapshot plus a separately validated active tab id. Exactly one populated tab must be marked active; malformed identity fails closed.

Bulk bootstrap preserves `windowId` outside the nested structural snapshot:

```text
{
  windowId,
  activeTabId,
  snapshot
}
```

This avoids an extra convenience query while preserving the planner boundary.

#### Mutation boundary

Structural/destructive mutations validate live target identity. `activateTab(windowId, tabId)` deliberately calls `chrome.tabs.update(tabId, { active: true })` directly for the focus hot path and then validates Chrome's returned tab/window identity.

Duplicate removal additionally re-plans from a fresh populated normal window within every mutation attempt. A duplicate and its surviving anchor must both have committed New Tab URLs with no pending navigation away. Orphan-window cleanup applies the same committed-page requirement and permits a bounded observation period for an anchor still loading. Every observation must still identify the same sole anchor in the same normal window. Unconfirmed removal eligibility defers cleanup; the normal structural reconciliation path can recover from invalidated duplicate targets.

Adapter reads and validations are point-in-time observations, not atomic locks.

### `tab-mutation-policy.js`

Single canonical mutation outcome vocabulary:

```text
success
transient-exhausted
tab-gone
window-gone
fatal
```

For Chrome's transient drag conflict, anchor moves allow 21 attempts per round (four 100 ms waits followed by sixteen 250 ms waits). Each attempt rechecks the window and anchor. Other mutations allow four attempts 100 ms apart. Retry exhaustion is observable and never mapped to success. Adapter retry timing is mutation recovery, never close causality evidence.

### `window-controller-session.js`

`chrome.storage.session` in-memory per-window store holding two temporary numeric records (never URLs, page content, or browsing history):

- `windowState:<windowId>`: last known active tab ID recovery hint across MV3 service-worker suspension.
- `anchorCreation:<windowId>`: safety-limit state (`count`, owned `tabId`, `blocked`, optional `duplicateRemoval`) that stops automated background New Tab creation in that window after three consecutive automated creation attempts without foreground interaction (for example, when competing extensions redirect or override background New Tabs).

Records are cleared on window close, consent withdrawal, extension disable/reload/update, or browser restart.

Authority remains:

```text
Live Chrome state
    > validated controller runtime state
    > storage.session recovery hints
```

Per-window session operations are serialized. This matters when a cold `onRemoved` is followed by Chrome's replacement `onActivated`: the removal read queued first sees the pre-activation hint, while the later activation write advances the hint afterward.

Bootstrap seeding is "set only if missing" so a fresh worker does not overwrite pre-wake evidence with a post-removal live active id before the triggering removal can consume the old hint. Explicit `onActivated` events update the hint normally.

Session hints never authorize destructive structural mutations and are never converted directly into focus API calls by the runtime.

## Restart-safe bootstrap

Listener registration is synchronous and precedes asynchronous bootstrap.

Global bootstrap uses one populated `windows.getAll({ populate: true, windowTypes: ["normal"] })` observation through the adapter. New/unknown windows use one populated `windows.get(windowId, { populate: true })` observation.

For each read the runtime captures the controller event revision before starting the live request. If controller-visible events arrive before the read completes, `BootstrapSeeded.observedRevision` is stale and cannot overwrite newer active/anchor evidence.

Unknown/non-normal windows remain mutation-inert until type is established. Cold `onActivated` session recovery hints likewise wait for normal-window verification before writing to `storage.session`, matching tab-replacement hint writes. A non-normal result closes/discards the provisional record and caches the confirmed non-normal window id worker-locally (cleared on window removal, disposal, or worker restart) to avoid repeated bootstrap reads. Window removal invalidates outstanding validation ownership so a late read cannot resurrect the controller.

## Cold-wake active-close boundary

After an active tab has already been removed, a live Chrome read can prove:

- the window still exists,
- its current type,
- its current tab structure,
- its current active tab.

It cannot prove the removed tab's former `active` bit.

A pre-wake `storage.session` active id can preserve historical evidence, but it cannot prove current causality or user intent.

Current real-Chrome characterization observes:

```text
active close:
  onRemoved(A) -> onActivated(replacement)

background close:
  onRemoved(background)

switch A -> B then close old A:
  onActivated(B) -> onRemoved(A)
```

The runtime/controller therefore uses no grace period. For a fresh controller, remove-first history plus a matching serialized session hint may recover the ordinary controller focus path after the window is validated. One post-removal replacement activation is tolerated because it is the currently observed active-close sequence; a second activation before unresolved recovery is treated as newer user-visible evidence and cancels that candidate.

This is a best-effort ambiguity policy, not a Chrome guarantee. See ADR 0008 and `docs/chrome-event-model.md`.

## Focus path vs reconciliation path

### Warm focus path

When controller state already knows the removed tab was active and a trustworthy different anchor exists:

```text
TabRemoved(active)
    -> FocusKnownAnchor
    -> adapter.activateTab(windowId, anchorTabId)
    -> FocusCompleted(...)
```

No session read, full snapshot, debounce, or ordinary reconciliation is deliberately placed before this direct activation attempt.

If the active tab was the anchor, or anchor identity is missing/stale, the controller uses `RecoverFocusedAnchor`, which performs bounded live structural recovery before activation.

### Reconciliation path

```text
readWindowSnapshot(windowId)
    -> planReconciliation(snapshot)
    -> bounded adapter mutations while ownership remains current
    -> optional validated post-read
    -> ReconcileCompleted(...)
```

Fresh reconciliation may refresh anchor identity but never active identity because the structural snapshot does not contain it.

## Cross-window movement

Detach and attach remain independent inputs to independent controllers.

The source invalidates matching active/anchor knowledge and requests reconciliation. Detach does not imply active-close focus. The destination independently requests reconciliation. Neither controller waits on the other.

The runtime additionally correlates a matching detached tab id with its subsequent attach event **only for orphan-window cleanup**. This is not a cross-window focus or reconciliation dependency. Once attachment completes, the adapter reads the moved tab to exclude New Tab anchors, verifies the source is still a normal window, and removes only its sole remaining New Tab. Source windows containing other tabs are not closed. Unknown/unverified sources require fresh bootstrap before cleanup. A documented drag-edit conflict may trigger one additional bounded cleanup round; there is no unbounded timer or retry loop. A service-worker restart during an in-flight transfer may forgo cleanup rather than risk closing an unrelated window.

## Lifecycle

Manifest V3 worker memory is ephemeral. A restart creates a fresh registry and rebuilds verified controller state from live Chrome observations.

`storage.session` exists only as lower-authority recovery state. It is not a permanent database and is not treated as proof for destructive mutation.

## Migration status

1. Characterize real Chrome event sequences. **Done.**
2. Build deterministic test primitives and pure reconciliation. **Done.**
3. Implement Chrome adapter and canonical mutation outcomes. **Done.**
4. Specify and implement production `WindowController`. **Done.**
5. Adversarially harden controller ownership/recovery. **Done.**
6. Cut production runtime over atomically to one controller per normal window. **Done in Issue #23 / PR #24.**
7. Remove unreachable pre-cutover coordination files after independent cutover hardening. **Done in Issue #27.**
8. Continue independent adversarial/real-Chrome regression testing for later behavioral changes.

## Architectural invariants

- Exactly one active coordination/mutation owner exists per verified normal window.
- `background.js` exposes only the `WindowControllerRuntime` production event path.
- Unknown/non-normal windows cannot structurally mutate or steal focus before live type verification.
- Structural reconciliation snapshots remain free of active-tab identity.
- Chrome event ordering is not promoted to a platform guarantee without official documentation.
- Ambiguous removal input never uses a timeout/grace period as causality evidence.
- `MutationOutcomeKind` is the single production semantic outcome vocabulary.
- Retry exhaustion is observable and never mapped to success.
- Focus-critical warm work is not intentionally delayed by ordinary reconciliation.
- Session recovery hints remain lower authority than live Chrome and validated controller state.
- Stale bootstrap/effect completions cannot overwrite newer controller-visible state.
- Reconciliation is bounded and cannot self-enqueue forever.
- Cross-window controllers remain independent.
- Worker restart does not depend on lost global memory.
- Production behavior is derived from the behavior contract, not tests alone.
