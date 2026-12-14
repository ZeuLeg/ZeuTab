# ADR 0008: Cut production runtime over atomically and model cold-wake removal recovery explicitly

- Status: Accepted
- Date: 2026-09-16

## Context

Issue #23 replaces the legacy distributed listener/focus/reconciliation coordination path with the production `WindowController` runtime.

Manifest V3 can terminate the service worker and discard all controller memory. If an active tab is then closed while the worker is cold, `tabs.onRemoved` can wake a fresh worker after Chrome has already removed the tab. A populated live-window read performed after that removal can prove the current window type, current tabs, and current active tab, but it cannot prove whether the removed tab had been active immediately before removal.

`chrome.storage.session` can preserve a prior active-tab identity across service-worker termination, but that identity is historical recovery state. It is not authoritative proof of user intent or of current Chrome state.

Real-Chrome characterization on Chrome for Testing 153.0.8010.47 observed:

- active close: `onRemoved(A)` then `onActivated(replacement)`;
- background close: `onRemoved(background)` with no activation;
- switch A -> B then close old A: `onActivated(B)` then `onRemoved(A)`;
- after a naturally-idled worker wakes for an active close, the persisted pre-wake active hint can still identify A while a live post-removal read sees only the replacement active tab.

The product E2E cutover additionally exposed an important consequence: active-anchor close necessarily uses asynchronous focused-anchor recovery, so treating the first post-remove replacement `onActivated` as unconditional supersession cancels the very behavior the product contract requires. The warm direct known-anchor path usually crosses its mutation boundary before that event, but the active-anchor recovery path cannot rely on doing so.

Chrome documents the individual event payloads and service-worker lifecycle, but does not document the relative cross-event ordering above as a causality guarantee.

## Decision

### Atomic production cutover

`src/background.js` registers only the v2 runtime listeners. The legacy `listeners.js` / `sync.js` / focus-barrier path remains in the repository temporarily but is unreachable from the production entry point.

There is exactly one active coordination/mutation owner per verified normal window: its `WindowController`.

### Bootstrap boundary

The Chrome adapter exposes deliberate bootstrap reads that obtain one populated live `Window` observation and return:

- a validated active tab id outside the planner payload; and
- the existing pure structural reconciliation snapshot unchanged.

Malformed active identity fails closed. Bootstrap seeds are revision-aware, so events seen while the live read is in flight make the older seed stale.

Unknown window types may have an unseeded provisional controller so events are not lost, but that controller cannot emit Chrome mutations until a populated live observation verifies the window as `normal`. Non-normal windows are discarded.

Bootstrap completion itself is not proof that its active identity predates the wake-triggering event. A fresh worker may finish a post-removal live bootstrap before Chrome dispatches the `onRemoved` callback that caused the wake. A ready controller whose active identity came only from bootstrap therefore remains eligible for the same lower-authority session-hint check until a real `onActivated` event has advanced its activation revision.

### Remove-first focus recovery

When a ready controller already knows that removed A was active, focus remains controller-owned. Direct `FocusKnownAnchor` keeps the existing hot path.

`RecoverFocusedAnchor` is slower because it must inspect/reconcile live structure before activation. For a focus intent created from actual remove-first active-close evidence, ownership permits at most one subsequent activation revision while that recovery is unresolved. This bounded allowance corresponds to the currently characterized Chrome replacement activation. A second activation is newer explicit evidence and supersedes unresolved recovery.

The allowance is event-count based, not time based. It introduces no timeout or grace period and does not label the first activation as definitively causal. If the first post-remove activation was actually a user action, the inputs are fundamentally ambiguous; that residual risk is documented below.

### Cold-removal recovery

The controller contract has an explicit `ColdRemovalHint` recovery input and controller-owned pending cold-removal state.

A session hint is considered only when:

1. the controller has a removal candidate whose pre-removal active identity could not be established from current worker event history, including the race where bootstrap seeded only post-removal live identity before `onRemoved` was delivered;
2. the window is validated as a normal live window;
3. the serialized `storage.session` recovery read says the previous active id was the removed tab; and
4. no more than the one observed post-removal replacement activation has arrived before recovery. A second newer activation invalidates the unresolved recovery candidate.

The hint is never turned into a focus call in the event router. It is sent to the `WindowController`, which owns the decision and emits the ordinary `FocusKnownAnchor` / `RecoverFocusedAnchor` effect. Structural/destructive mutations still require live adapter validation.

Session operations are serialized per window. A removal read queued before the replacement `onActivated` write therefore observes the pre-activation hint. Bootstrap seeding does not overwrite an existing hint; explicit `onActivated` events advance it. A mismatching hint clears the pending recovery candidate.

No timeout, grace period, activation-check timer, or causal label such as `wasActiveClose` is introduced.

## Unavoidable ambiguity

A live post-removal read cannot reconstruct the removed tab's former `active` bit. A matching session hint improves restart recovery but remains historical evidence.

The remove-first + matching-hint policy preserves the active-close behavior observed in current Chrome without claiming that event order is a platform guarantee. Likewise, allowing one post-remove activation to keep focused-anchor recovery alive preserves active-anchor close under the currently characterized replacement sequence without claiming that activation was necessarily Chrome-generated.

If Chrome changes ordering, or if user activity produces an indistinguishable sequence, the input can remain ambiguous. A second activation after the pending removal is treated as newer explicit evidence and cancels unresolved recovery. There is intentionally no millisecond threshold for deciding whether the first activation was replacement or user intent.

This limitation is documented rather than hidden behind timing heuristics.

## Consequences

### Positive

- Production no longer has two mutation owners.
- Warm and cold-wake active close remain recoverable through the controller architecture.
- Active-anchor close is not accidentally cancelled by Chrome's currently observed replacement activation.
- The pure reconciliation snapshot remains free of active identity.
- New-window and bootstrap races are deterministic and testable.
- Session hints retain their lower authority than live Chrome state.

### Negative / remaining boundary

- A session hint cannot mathematically prove pre-removal causality.
- The first post-remove activation can be observationally ambiguous; preserving the product close behavior can temporarily outrank that one activation while focused-anchor recovery is unresolved.
- Already-dispatched Chrome mutations remain non-cancellable, as described by ADR 0007.
- Legacy source files remain until a later cleanup issue; their presence is not production reachability.

## Validation requirements

The cutover is protected by deterministic registry/bootstrap/lifecycle tests, the existing adversarial controller suite with supersession preserved for a second newer activation, real-Chrome event characterization including natural worker idle, and product E2E that closes browser targets rather than relying only on extension-initiated `chrome.tabs.remove()`.
