# ADR 0006: Implement the production WindowController core with a dedicated effect runner

- Status: Proposed for v2
- Date: 2026-09-16

## Context

PR #18 established the canonical pure WindowController transition contract, while PR #17 established the production Chrome adapter and the single `MutationOutcomeKind` vocabulary. Issue #19 needs to turn those contracts into executable production components without cutting the current `background.js` / listener / focus / close runtime over yet.

The production implementation has to preserve several boundaries at once:

- reducer policy must remain canonical rather than being reimplemented around async calls,
- direct known-anchor focus must stay on the low-latency adapter path,
- reconciliation must use the pure planner,
- stale controller work must stop before any later independently dispatchable mutation,
- an adapter call already in progress cannot be cancelled between the adapter's internal bounded retry attempts,
- recovery scheduling must be bounded and must never become a close-intent timer,
- current structural snapshots do not establish active-tab identity.

Current Chrome Extensions documentation was rechecked for the Tabs and Windows APIs. `tabs.update()` returns the updated `Tab | undefined`; `tabs.move()` returns moved `Tab` objects; tab mutations can be transiently rejected while a user drags a tab; populated window reads and window-type filtering remain supported. Those platform facts stay behind the existing adapter boundary. The effect runner does not parse Chrome error strings.

References:

- <https://developer.chrome.com/docs/extensions/reference/api/tabs>
- <https://developer.chrome.com/docs/extensions/reference/api/windows>

## Decision

### Separate the state owner from the effect runner

Add two production components:

- `src/window-controller.js`: owns one window's controller state, delegates every transition to `reduceWindowController()`, and forwards emitted Chrome-free effects.
- `src/window-controller-effects.js`: executes those effects through the production adapter and feeds canonical completion events back to the controller.

The current production listener wiring does **not** instantiate or route through these components in Issue #19. Existing user-visible behavior therefore remains on the legacy runtime until a later migration task.

No `WindowControllerRegistry` is added yet. Issue #19 does not need a registry to prove one-controller-per-window ownership: independent controller instances already provide deterministic multi-window coverage. Registry/bootstrap construction should be introduced only when listener/bootstrap migration actually needs it.

### Operation ownership is cooperative at adapter-call boundaries

The effect runner checks current controller ownership before every independently dispatchable Chrome mutation. The multi-step `RemoveDuplicatesThenMove` plan checks ownership again after duplicate removal and before the move.

Focus ownership includes both the operation id and its captured `activationRevision`. A newer `TabActivated` therefore makes a recovery operation non-current before any later mutation can cross the adapter boundary. The pure reducer deliberately keeps that stale `focusOperation` record until a completion arrives, so a recovery suppressed for newer activation feeds a canonical `success` completion only to release ownership. The reducer sees the activation revision mismatch, accepts no active-tab identity from that stale completion, and can continue already-requested reconciliation.

A Chrome adapter call that already started remains non-cancellable under the current adapter API, including its internal retry attempts. The runner does not hide that boundary with a delay, cancellation fiction, or timing heuristic. Late completion is tagged with the original operation id and the canonical reducer suppresses stale state changes.

### Keep direct focus direct

`FocusKnownAnchor` maps directly to:

```text
adapter.activateTab(windowId, tabId)
```

The runner adds no snapshot query, storage read, debounce, or structural reconciliation in front of that call. The adapter remains responsible for returned tab/window identity validation and canonical outcome mapping.

### RecoverFocusedAnchor is live-state recovery, not adapter policy

Focused-anchor recovery uses the smallest bounded domain sequence available through the existing adapter:

```text
readWindowSnapshot(windowId)
-> exclude the known-removed tab id from anchor eligibility
-> planReconciliation(snapshot)
-> execute the planner's bounded mutations while ownership remains current
-> re-read structural state after mutation
-> validate a converged live anchor
-> activate the validated anchor
-> FocusCompleted(operationId, canonical outcome)
```

The known removed id is never activated even if a stale live observation were to classify it as an anchor. Structural planning remains exclusively in `planReconciliation()`; the effect runner only interprets the returned plan kind.

If a Chrome mutation reports success but the post-mutation live snapshot no longer satisfies the structural invariant, the runner does not report an unvalidated success. It uses canonical `tab-gone` as the recoverable completion for that invalidated structural target so the reducer's existing bounded follow-up policy can converge from the newer live state. No second semantic outcome vocabulary is introduced.

### Reconciliation executes every canonical planner kind

`RunReconciliation` follows:

```text
readWindowSnapshot(windowId)
-> planReconciliation(snapshot)
-> execute NoOp / CreateAnchor / RemoveDuplicateAnchors /
   MoveAnchorRight / RemoveDuplicatesThenMove
-> validate final live structure after mutations
-> ReconcileCompleted(operationId, canonical outcome, validated anchorTabId?)
```

A fresh successful completion may refresh only validated anchor identity. Active identity is never inferred from the structural snapshot.

### ScheduleReconciliation is a one-follow-up recovery primitive

The scheduler is injectable. A failed ordinary reconciliation may arm one delayed callback. If that callback produces a reconciliation which fails with another schedulable outcome, it cannot arm another timer; this prevents a self-sustaining timer loop.

If the callback fires while focus-critical work is active, it dispatches the normal `ReconciliationRequested` input and lets the reducer's existing dirty-bit policy coalesce the request behind focus. Its one-retry provenance is retained until that reconciliation actually starts.

Any newer reconciliation invalidates an older scheduled callback. Closing the controller invalidates outstanding scheduled callbacks. The default delay is application recovery policy only and is never evidence for active-close classification.

## Testing decision: re-evaluate `fast-check`, continue deterministic interleavings

`fast-check` was re-evaluated now that real async completion and scheduler interleavings exist. It is still not added in Issue #19 for concrete reasons:

- the externally controllable runner interleaving points are small and explicit: snapshot completion, mutation completion, controller event dispatch, and scheduler callback;
- adapter-internal retry attempts are intentionally not cancellable/interleavable from this layer, so property scheduling cannot explore inside that boundary without replacing the real adapter contract with a fake one;
- deterministic deferred promises and an injected scheduler directly enumerate the ownership-loss points that matter and produce minimal named failures without random replay infrastructure;
- a useful model-based `fast-check` suite here would require maintaining a second async command/state model that substantially mirrors the canonical reducer and runner ownership rules, creating a competing source of policy truth for limited additional coverage;
- adding a new dependency/lockfile/CI surface is therefore not justified by measurable coverage gain at this stage.

Re-evaluate again when listener/bootstrap routing introduces larger cross-controller/lifecycle command sequences where generated shrinking can explore state space without duplicating the controller policy itself.

## Consequences

### Positive

- Production state ownership and effect execution are now concrete while the current runtime remains untouched.
- The pure reducer remains the only state-transition policy source.
- The pure reconciliation planner remains the only structural planning source.
- `MutationOutcomeKind` remains the only semantic mutation vocabulary.
- Known-anchor focus keeps its direct hot path.
- Recovery and reconciliation are bounded, ownership-aware, and final-state validated.
- Deterministic tests can inject delayed adapter promises and scheduling without building a fake Chrome browser.

### Limitations / follow-up

- An adapter call already in progress cannot be cancelled between its internal retries or undone after Chrome receives the mutation.
- The new controller is not yet connected to `background.js`, listeners, bootstrap, session recovery, or current close/focus wiring.
- A later migration task still needs explicit construction/routing for one controller per normal window and a separately validated active-tab bootstrap source.
- Legacy locks, focus barriers, activation checks, and pending-sync structures remain until the production routing migration has equivalent coverage and Architecture & Control approves their removal.
