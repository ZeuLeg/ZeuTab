# ZeuTab Behavior Contract

This document defines the externally observable product behavior of ZeuTab. Architecture and implementation may change, but these invariants are the source of truth unless this contract is deliberately revised.

## Scope

ZeuTab manages **normal, non-incognito Chrome windows** only. The manifest explicitly disallows incognito access (`"incognito": "not_allowed"`); Chrome enforces this boundary. It does not replace Chrome's New Tab page, add a popup, or expose user configuration.

## Core invariants

For every normal, non-incognito Chrome window:

1. Exactly one unpinned, ungrouped real Chrome New Tab outside Split View acts as the **anchor**. Pinned, grouped and Split View New Tabs are user-organized content: ZeuTab does not move or remove them as anchors.
2. The anchor is always the rightmost tab.
3. There is one logical anchor. When the user returns to a New Tab through navigation, prefer that tab as the anchor without changing its history. Close only duplicates with positive freshness evidence. If several New Tabs may contain history, keep them all; the active returning tab becomes rightmost. Otherwise prefer a protected candidate, using the rightmost candidate to break ties.
4. If the anchor is moved away from the right edge, ZeuTab returns it to the far right.
5. If the anchor navigates away from Chrome's New Tab page, is pinned, joins a group, or enters a Split View, it stops being an anchor and ZeuTab creates or selects a replacement.
6. Closing the active tab transfers focus to the anchor as directly as the platform allows.
7. Closing a background tab must not steal focus.
8. Closing the active anchor recreates or selects a replacement anchor and transfers focus to it.
9. Moving tabs between windows causes both the source and destination windows to converge back to the contract.
10. Browser startup, extension startup/install, and Manifest V3 service-worker restarts must rebuild sufficient runtime state and reconcile already-open normal windows.
    A browser-emitted tab identity replacement (`tabs.onReplaced`) is structural, not a user close. Preserve focus, invalidate stale anchor identity, update known active identity and reconcile the live destination. Both replaced IDs are ineligible for destructive freshness.
11. When a content tab moves out of a verified normal window and only the New Tab anchor remains, ZeuTab removes that orphaned anchor only if it has positive freshness evidence, so Chrome can close the empty source window. An intentionally opened New Tab-only window with no tab-detach event stays open. Moving the anchor itself does not trigger this cleanup.

## Focus hot path

When the extension already has trustworthy in-memory knowledge of the active tab and anchor for a window, an active-tab close must not intentionally wait for:

- `storage.session` reads,
- a full `tabs.query()` reconciliation,
- debounce timers,
- unrelated structural repair work.

The focus handoff is latency-sensitive. Structural reconciliation follows separately. A retry after a rejected activation must preserve newer observed focus, even if Chrome may have selected that tab automatically, and must revalidate the target's window and anchor eligibility before issuing a new activation. Already-issued Chrome calls cannot be cancelled.

A settled, verified window with a known anchor need not reconcile isolated title, favicon, audio, mute or auto-discardable metadata changes on a known ordinary content tab. Freshness evidence is still observed before this optimization. Navigation, anchor eligibility, unknown or combined structural changes, and pending repair/focus work remain on the normal event path.

## State authority

The authoritative source for the actual browser state is Chrome itself.

Runtime in-memory state may be used for low-latency decisions when it is known to be current. `storage.session` is recovery state, not an unquestionable source of truth for destructive mutations.

## Failure behavior

Duplicate and orphan-anchor cleanup must preserve tabs when the currently committed page cannot be confirmed as an eligible (unpinned, ungrouped, outside Split View) New Tab. A current New Tab URL is not proof of an empty history. Chrome exposes no read-only per-tab back/forward history query to this extension. ZeuTab records positively observed new births and its own anchor creation using numeric IDs only in the currently active runtime’s memory; any observed non-New-Tab navigation or user organization invalidates freshness, even if the tab later leaves that organization. On Chrome 140+, Split View membership is checked through optional tab metadata; its absence on older Chrome does not make an ordinary New Tab ineligible. A worker restart or consent reactivation discards this evidence. No session-storage value can authorize a removal, even if a previous invalidation or consent cleanup failed. Unknown, restored, and potentially history-bearing tabs are protected, so extra New Tabs or orphan windows may remain open after a restart. Duplicate cleanup must also preserve a live confirmed survivor. If removal eligibility is uncertain, prefer leaving tabs open to closing user content.

Transient browser mutation failures must not be silently interpreted as success. If Chrome temporarily rejects a tab edit (for example while the user is dragging a tab), ZeuTab must either retry within a bounded policy or schedule bounded reconciliation so the window can converge later.

Before retrying a rejected anchor creation, ZeuTab rechecks the live snapshot. If another suitable New Tab already exists, it abandons the old create plan and reconciles instead of creating a redundant tab.

If a competing extension redirects the background New Tabs created by ZeuTab before the user interacts with them, stop automated creation in that window after three consecutive attempts. Preserve redirected content, continue managing other windows, and retain the safety limit across service-worker restarts. A momentarily native-looking URL in an untouched background tab or its removal by ZeuTab’s own validated duplicate cleanup is not recovery evidence. A live, committed foreground native New Tab permits safe recovery; toggling consent also starts a new session. This protection uses temporary numeric window/tab IDs and counts, not URLs or browsing history. Chrome does not distinguish all user actions from other extensions’ actions; the safeguard is for repeated background redirects rather than a blanket limit on legitimate new-tab use.

Permanent or non-transient failures should not produce unbounded retry loops. During global startup, a malformed window must remain unverified without blocking healthy windows; incomplete discovery receives a bounded retry budget and stops on runtime disposal.

## Non-goals

ZeuTab does not:

- store browsing history,
- transmit tab data,
- replace the New Tab page,
- manage incognito/non-normal windows unless explicitly added to this contract later,
- guarantee behavior that the Chrome extension APIs make impossible to distinguish reliably.

## Contract verification

Every production change that can affect these behaviors must be covered by appropriate tests. User-reported regressions should receive a regression test whenever reasonably possible before or alongside the fix.
