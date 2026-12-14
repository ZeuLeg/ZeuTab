# ADR 0005: Use a deterministic WindowController transition and explicit ambiguity policy

- Status: Proposed for v2
- Date: 2026-09-16

## Context

ZeuTab v2 needs one coordination owner per normal Chrome window. Current production behavior still distributes active/anchor state, focus barriers, reconciliation locks/pending work, anchor creation coalescing, and activation/removal checks across multiple modules.

Issue #11 also established an important platform boundary. Current tested Chrome empirically emitted:

```text
active close:
  onRemoved(A) -> onActivated(replacement)

switch A -> B then close old A:
  onActivated(B) -> onRemoved(A)
```

Chrome documents the individual tab events but not that relative ordering as a causality guarantee. A future controller must not turn the observation into a platform promise or replace uncertainty with a grace-period heuristic.

Issue #15 / PR #17 subsequently implemented the production Chrome adapter and mutation policy. That work defines the canonical semantic outcome vocabulary and an explicitly non-atomic live-state boundary. This ADR is integrated against that implemented boundary.

## Decision

Adopt a pure per-window transition contract:

```text
state + normalized event -> new state + Chrome-free effect intents
```

The detailed contract is `docs/window-controller-contract.md`; `src/window-controller-contract.js` is its executable reference reducer. It is not wired into production by this ADR.

### Reuse the production mutation vocabulary

`MutationOutcomeKind` from `src/tab-mutation-policy.js` is the single source of truth for:

```text
success
transient-exhausted
tab-gone
window-gone
fatal
```

The controller contract imports that production object instead of maintaining a duplicate enum.

### Single owner and focus priority

The controller owns:

- trusted active and anchor identities,
- monotonic browser-event and activation revisions,
- one focus operation plus at most one latest pending focus intent,
- one reconciliation dirty bit plus at most one reconciliation operation,
- monotonic operation ids.

It does not own distributed lock maps, focus counters, activation-timer maps, or deferred-callback registries.

Reconciliation cannot start while focus work is active or pending. A confidently required active-close focus handoff supersedes ordinary reconciliation ownership and is emitted immediately.

### Adapter operation ownership is cooperative, not atomic

The future effect runner checks controller ownership before starting each adapter operation and between multiple adapter operations.

The production adapter owns its bounded retry loop internally. Once an adapter call has started, the controller cannot currently cancel individual retry attempts inside it. Chrome mutations already dispatched cannot be undone. Later completion is still tagged with the original controller operation id and is ignored if stale.

Post-result tab/window validation improves safety but does not make Chrome state atomic. Later authoritative browser events/live reads remain the recovery source.

### Removal classification

`TabRemoved(A)` receives active-close treatment only when A is still the controller's trustworthy active identity immediately before processing removal.

If a newer `TabActivated(B)` has already been processed, removal of old A does not force anchor focus. ZeuTab prefers avoiding focus theft over guessing active-close intent when inputs are genuinely ambiguous.

If a remove-first active close was already confidently classified and emitted focus, a later activation does not retroactively imply a timeout-based classifier. It simply becomes newer authoritative evidence and makes older controller work stale where applicable; an already-started adapter call remains a residual non-atomic race.

### Structural snapshots do not establish active identity

The implemented adapter's structural snapshots are planner inputs and intentionally omit active-tab identity. `readNormalWindowSnapshots()` preserves `{ windowId, snapshot }` routing identity, but `snapshot` itself contains only structural planner fields.

Therefore:

- bootstrap must obtain trustworthy active identity from a separately validated live read or deliberate adapter extension,
- reconciliation success may refresh validated anchor knowledge,
- reconciliation success must not overwrite active identity from structural snapshot data that does not contain it.

### Failure follow-up

`transient-exhausted` and `tab-gone` reconciliation outcomes may emit one bounded scheduling intent. Exhausted reconciliation does not synchronously self-enqueue forever. `fatal` does not automatically retry.

Adapter retry timing is mutation recovery only; the retry interval is never close-intent evidence.

## Consequences

### Positive

- Production WindowController work has an explicit state/event/effect contract.
- The adapter and controller share one semantic outcome source of truth.
- Event-order assumptions are isolated and testable.
- Focus remains the latency-sensitive path.
- Structural bursts coalesce without debounce-based correctness.
- Stale completions cannot overwrite newer controller state.
- Per-window coordination does not recreate the existing distributed lock/barrier architecture.
- Bootstrap window identity mapping aligns with the implemented adapter.
- Adapter non-atomicity is explicit instead of hidden behind pre/post checks.

### Trade-offs and limitations

- If Chrome legally delivers replacement activation before removal for an active close, the controller cannot distinguish it from a real switch-then-close-old history. In that ambiguous order it preserves the newer activation and reconciles structure rather than stealing focus.
- A started adapter call, including its internal bounded retries, is not currently cancellable by a newer controller event.
- Post-result identity validation can detect some races but cannot prove durable browser state after return.
- The current adapter has no bootstrap active-tab read in its structural snapshot API, so production controller wiring must deliberately define that live-state source.

## Rejected alternatives

### Maintain a controller-specific semantic outcome enum

Rejected after PR #17 because it would duplicate `MutationOutcomeKind` and allow adapter/controller semantics to drift.

### Treat Issue #11 observed order as guaranteed

Rejected because Chrome does not document the relative ordering guarantee.

### Use zero-delay, 100 ms, retry timing, or another grace period to classify intent

Rejected because elapsed time does not prove user intent. The production retry delay is application mutation policy, not platform causality evidence.

### Add a pre-query before direct anchor activation

Rejected for the confident focus hot path. The implemented `activateTab(windowId, tabId)` intentionally performs direct activation and validates Chrome's returned identity afterward.

### Keep independent locks/maps/barriers and wrap them in a controller

Rejected because it preserves multiple owners of one window's coordination state.

### Allow unbounded immediate retry after reconciliation exhaustion

Rejected because it can create self-sustaining loops during transient edit conflicts or rapidly changing state.

## Validation

Issue #16 supplies named deterministic adversarial tests, bounded shortest-first generated state exploration, and small controller↔production-adapter contract tests. Existing real-Chrome event characterization and product E2E remain the platform/product regression layers.
