# ADR 0003: Separate focus handoff from structural reconciliation

- Status: Proposed for v2
- Date: 2026-09-16

## Context

The active-tab close behavior is latency-sensitive: users notice delayed or late focus stealing immediately. Structural reconciliation, in contrast, may require querying tabs, removing duplicates, moving an anchor, or recovering from transient mutation failures.

Combining both paths risks delaying focus or letting structural work race focus-critical mutations.

## Decision

Model focus handoff and structural reconciliation as distinct paths coordinated by the same per-window controller.

When trustworthy runtime state identifies a removed active tab and known anchor, dispatch the focus attempt immediately without an intentional storage read, full tab query, or debounce.

Structural reconciliation is requested after/beside the focus path and runs only when it cannot interfere with an in-flight focus-critical mutation.

## Consequences

- Active close remains responsive.
- Structural repair remains eventually convergent.
- The controller must explicitly define what happens when focus mutation fails or exhausts transient retries.
- Tests must cover events that arrive while focus work is in flight.
