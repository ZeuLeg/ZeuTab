# ADR 0009: Harden cutover bootstrap completion and removed-window terminality

- Status: Proposed for v2
- Date: 2026-09-16

## Context

Issue #25 independently attacked the production WindowController runtime introduced by Issue #23 / PR #24. Two runtime lifecycle assumptions failed deterministic regression tests.

First, `bootstrapAllWindows()` treated any adapter result with `kind: success` as a completed global bootstrap even when the `windowBootstraps` payload, or an entry inside it, was malformed. That made a malformed successful boundary result terminal for the worker lifetime and prevented a later bootstrap retry from discovering normal windows that had never been verified.

Second, `windows.onRemoved(windowId)` deleted the current registry record but did not prevent later already-queued work for the same id from creating a new record. A stale global bootstrap result could therefore verify a removed window again, and a late activation could start another per-window validation and enqueue a new `storage.session` active hint after cleanup.

Chrome's current Windows API documentation states that window ids are unique within a browser session. The removed id can therefore be treated as terminal for the remainder of this service-worker instance without blocking a legitimate replacement window.

## Decision

### Malformed global bootstrap is retryable failure

A `success` result from `readNormalWindowBootstraps()` is accepted as globally complete only when:

- `windowBootstraps` is an array; and
- every entry has an integer `windowId`, an integer `activeTabId`, and a normal-window structural snapshot.

Valid entries in a partially malformed batch may still seed controllers, but the global bootstrap is not marked complete. A later bootstrap call can retry the full live read and verify any missing window. Fatal/read failures remain retryable as before.

This is defensive validation at the runtime/adapter boundary. It does not create a second snapshot model or semantic outcome vocabulary.

### A removed window id is terminal inside the runtime instance

The runtime records window ids observed through `windows.onRemoved` in a worker-local tombstone set. `getOrCreateRecord()` refuses those ids, so stale bulk bootstrap results and late tab events cannot recreate controller state for a removed window.

`handleActivated()` writes the session recovery hint only after routing succeeded. A tombstoned id therefore cannot rewrite session recovery evidence after `clearWindow()` has been requested.

The tombstone is registry lifecycle metadata, not another controller or state machine. It owns no tab policy, focus policy, reconciliation policy, or semantic mutation outcome. Its only purpose is to preserve the existing terminal `WindowRemoved` boundary against stale asynchronous/runtime event delivery.

The set lasts only for the Manifest V3 worker instance. Chrome window ids are documented as unique within the browser session, and worker termination naturally bounds retained tombstones.

## Preserved boundaries

This hardening does not change:

- the pure WindowController reducer as canonical tab/focus policy;
- the pure reconciliation planner;
- the production `MutationOutcomeKind` vocabulary;
- the Chrome adapter boundary;
- one controller owner per live normal window;
- `storage.session` as recovery evidence only;
- the bounded one-post-remove-activation recovery policy from ADR 0008;
- direct known-anchor focus as the latency-sensitive path;
- the rule against close-intent timing/grace-period heuristics.

Adversarial focus testing also exercised a newer structural event arriving while focused recovery was awaiting a live snapshot. The existing ownership/effect sequencing did not dispatch a stale structural mutation in that deterministic interleaving, so no focus-ownership architecture change was justified.

## Consequences

- malformed bootstrap data cannot permanently suppress later worker-local bootstrap attempts;
- `WindowRemoved` remains terminal even against a stale global bootstrap completion;
- late activation cannot recreate removed-window controller state or repopulate its session hint;
- normal window ids not observed as removed continue to use provisional validation during startup/event races;
- no timing heuristic, fallback listener path, duplicate planner, or new coordination owner is introduced.

## Evidence

Regression coverage added by Issue #25 includes malformed top-level and per-entry bootstrap results, fatal bootstrap retry, stale bulk-bootstrap completion after window removal, late activation after window removal, session read rejection, session write rejection, and a focused-recovery mutation-boundary attack.

The red pre-fix CI runs and final validation state are recorded in PR #26.

Official platform reference:

- <https://developer.chrome.com/docs/extensions/reference/api/windows> — `Window.id` is unique within a browser session.
