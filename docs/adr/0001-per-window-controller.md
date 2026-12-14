# ADR 0001: Use one runtime coordination controller per normal window

- Status: Proposed for v2
- Date: 2026-09-16

## Context

The current implementation coordinates one window through several independent module-level structures: active/anchor memory, focus barriers, reconciliation locks/pending work, anchor creation coalescing, and activation/removal classification.

Each mechanism is locally reasonable, but correctness depends on their combined interleaving. Recent regressions have concentrated around stale anchor identity, focus/reconciliation races, activation/removal ordering, and retries completing differently than callers assume.

## Decision

Introduce one `WindowController` instance per normal Chrome window as the single owner of runtime coordination state.

The controller may delegate pure decisions and Chrome effects to other modules, but other modules must not independently own competing coordination state for the same concern/window.

A registry maps `windowId` to controllers. Window removal destroys the corresponding controller.

## Consequences

### Positive

- Race reasoning becomes local to one state owner.
- Tests can drive deterministic event sequences through one boundary.
- Focus and reconciliation coordination is explicit.
- Obsolete cross-module maps/locks can eventually be removed.

### Negative

- The controller can become a god object if pure policy/effect logic is not kept separate.
- Migration must be incremental to avoid rewriting all behavior at once.

## Guardrails

- Pure reconciliation planning remains outside the controller.
- Chrome API calls remain behind an adapter.
- Event routing remains thin.
- Storage remains a separate recovery abstraction.
