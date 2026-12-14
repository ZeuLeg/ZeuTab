# ADR 0007: Harden WindowController async ownership under adversarial interleavings

- Status: Proposed for v2
- Date: 2026-09-16
- Issue: #21

## Context

Issue #19 / PR #20 implemented the production `WindowController` state owner and effect runner without wiring them into the current Chrome listener runtime. Issue #21 independently attacked that implementation rather than treating its tests or design confidence as authoritative.

Two deterministic regression classes exposed gaps between reducer freshness and effect-runner ownership:

1. a reconciliation whose `operationId` was still current could keep dispatching later mutations from an old snapshot after newer controller-visible evidence advanced `eventRevision`;
2. stale async completions, including `window-gone`, and stale rejected promises could still close or wedge a controller even though newer evidence had already invalidated the operation's observation.

The first failure is especially unsafe for duplicate removal: a newly activated tab could become newer evidence while an older reconciliation snapshot still classified that same tab as a duplicate anchor to remove.

## Decision

### Reconciliation ownership includes the captured event revision

A reconciliation is current only while all of these remain true:

- the controller is not closed,
- its `operationId` is still the reducer-owned reconciliation operation,
- the operation's `startedRevision` matches the emitted effect,
- `startedRevision === eventRevision`.

This is a cooperative cancellation boundary. It prevents any later independently dispatchable mutation from crossing the adapter boundary after newer controller-visible evidence appears. An adapter operation already dispatched to Chrome remains non-cancellable.

If `TabActivated` advances the revision while reconciliation is in flight, the reducer preserves the consumed reconciliation dirty bit. Releasing the stale operation therefore starts one fresh reconciliation from live state rather than silently losing the structural work that had already been requested.

### Stale completion semantics are ignored

A matching operation id is not sufficient to make an async result authoritative.

- A focus completion whose captured `activationRevision` is stale releases focus ownership but its semantic outcome cannot close the controller, clear identities, or trigger fallback policy.
- A reconciliation completion whose `startedRevision` is stale releases reconciliation ownership but its semantic outcome cannot close the controller, refresh anchor identity, or schedule recovery by itself.

Newer reducer state and live follow-up reads remain authoritative. `WindowRemoved` is still independently terminal.

### Rejected promises must release stale ownership

Unexpected adapter promise rejection is normalized at the effect-runner boundary. If reconciliation still owns the current revision, rejection completes as canonical `fatal`. If ownership has already been lost, the runner feeds canonical `success` only as a stale release signal; the reducer ignores that result's semantics by revision while preserving any newer dirty request.

This also ensures automatic-retry provenance is cleaned up instead of leaking with a permanently wedged stale operation.

No Chrome error string, retry attempt count, or new semantic outcome kind crosses into controller policy.

## Generated exploration decision

`fast-check` was re-evaluated after the adversarial pass. It is still rejected for Issue #21.

The meaningful controller interleaving points are explicit and externally controllable with deferred promises and an injected scheduler: initial reads, mutation completions, final validation reads, activation completions, controller events, cancellation, and timer callbacks. A useful generated model would need to duplicate ownership, dirty-bit, scheduling-budget, and focus-priority policy closely enough to become a second state machine. That would violate the single-policy-source constraint while adding little evidence beyond the named deterministic matrix.

Issue #21 therefore expands deterministic adversarial matrices instead. They provide minimal counterexamples and stable CI replay without a new dependency or competing policy model. Generated exploration should be re-evaluated when listener/bootstrap cutover creates a materially larger routing state space that can be explored without mirroring the controller policy.

## Real Chrome boundary decision

No controller-specific real-Chrome harness is added in Issue #21. The production controller is still intentionally not wired into listeners/bootstrap. A meaningful harness would therefore need to invent temporary routing/bootstrap infrastructure that the cutover task has not yet specified, creating speculative code solely to obtain a “real Chrome” label.

The existing real-Chrome event-characterization suite and legacy product E2E remain required and are preserved in CI. They validate Chrome/event and current-product boundaries, but they are **not** claimed as direct E2E evidence for the new controller. Direct controller/runtime E2E belongs after the actual cutover wiring exists.

## Consequences

- Newer controller-visible evidence prevents stale reconciliation from dispatching later mutations.
- Already-dispatched Chrome work remains explicitly non-cancellable.
- Stale `window-gone` and other stale outcomes cannot overwrite newer reducer evidence.
- Rejected stale promises cannot leave reconciliation ownership wedged or automatic-retry provenance stranded.
- The pure reducer remains the transition-policy source of truth.
- `planReconciliation()` remains the structural-policy source of truth.
- Production `MutationOutcomeKind` remains the only semantic outcome vocabulary.
- No timing heuristic, new state machine, runtime listener wiring, or user-visible behavior change is introduced.
