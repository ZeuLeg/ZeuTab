# ADR 0002: Treat live Chrome state as authoritative

- Status: Proposed for v2
- Date: 2026-09-16

## Context

Manifest V3 service workers can restart and lose in-memory state. ZeuTab also persists recovery hints in `chrome.storage.session`.

Persisted or in-memory state can become stale when tabs navigate, close, move between windows, or when events race with asynchronous work.

## Decision

Use this authority hierarchy:

```text
Live Chrome state
    > validated controller runtime state
    > storage.session recovery hints
```

Runtime state may be trusted for the low-latency focus hot path when its freshness is established by recent synchronous event handling. Session state is used only to aid recovery and must be revalidated before destructive structural actions.

## Consequences

- Restart recovery is robust to stale tab identifiers.
- The focus hot path can remain fast without turning persistence into the primary runtime database.
- Some operations require snapshot validation before mutation, increasing code compared with blindly trusting persisted state.
