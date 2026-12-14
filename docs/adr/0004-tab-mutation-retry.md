# ADR 0004: Centralize Chrome tab mutation retries and outcomes

- Status: Proposed for v2
- Date: 2026-09-16

## Context

Chrome can temporarily reject tab edits while a user is dragging a tab. Retrying is appropriate for documented transient edit-lock failures, but callers currently risk treating retry exhaustion as if the requested mutation succeeded. Unbounded re-enqueueing is also unsafe.

## Decision

Route production tab mutations through a shared adapter/policy boundary.

The boundary performs bounded retries only for known transient conditions and returns semantic outcomes such as:

```text
success
transient-exhausted
tab-gone
window-gone
fatal
```

Retry exhaustion is never mapped to success. The per-window controller decides whether a bounded delayed reconciliation/focus recovery is needed.

Unknown failures are surfaced and must not enter infinite retry loops.

## Consequences

- Mutation semantics become consistent across create/update/move/remove operations.
- Callers can test failure behavior without parsing Chrome error messages themselves.
- The adapter/policy must remain narrow and not absorb domain decisions that belong to the controller.
