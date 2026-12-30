# ZeuTab v2 WindowController Contract

## Status

`WindowController` is the production per-window coordination owner as of Issue #23. The executable reference is the pure transition in `src/window-controller-contract.ts`:

```text
state + normalized event -> new state + Chrome-free effect intents
```

`src/window-controller.ts` owns one window's runtime state, `src/window-controller-effects.ts` executes effects, and `src/window-controller-runtime.ts` owns registry/routing/bootstrap lifecycle only.

State authority remains:

```text
Live Chrome state
    > validated controller runtime state
    > storage.session recovery hints
```

ADRs 0005–0009 define the detailed ownership, effect, adversarial, cutover, restart-recovery, and removed-window terminality decisions.

## Production boundaries

The controller consumes the canonical `MutationOutcomeKind` from `src/tab-mutation-policy.ts` (`success`, `transient-exhausted`, `tab-gone`, `window-gone`, `fatal`). There is no parallel controller outcome vocabulary.

The Chrome adapter exposes:

```text
readWindowSnapshot(windowId)
readTabAnchorStatus(tabId)
readNormalWindowSnapshots()
readWindowBootstrap(windowId)
readNormalWindowBootstraps()
createRightmostAnchor(windowId, { active })
activateTab(windowId, tabId)
moveTabRight(windowId, tabId)
removeTabs(windowId, tabIds)
removeOrphanedAnchor(windowId, anchorId)
```

The pure structural reconciliation snapshot stays:

```text
windowType
tabs[]: { id, index, isAnchor, removable?, preferred? }
```

It does **not** gain active identity. A bootstrap observation uses one populated live Chrome window and returns a separately validated active id plus that unchanged structural snapshot. Exactly one populated tab must be active or bootstrap fails closed.

## Platform evidence boundary

Current real-Chrome characterization observes:

```text
active close:
  onRemoved(A) -> onActivated(replacement)

background close:
  onRemoved(background)

switch A -> B then close old A:
  onActivated(B) -> onRemoved(A)
```

After a naturally-idled worker wakes for an active close, characterization also shows that a pre-wake session hint can still name removed A while live post-removal Chrome state only exposes the replacement active tab. Live state cannot reconstruct A's former `active` bit.

Chrome documents the individual events and worker lifecycle, but not the relative cross-event order above as a causality guarantee. No timeout, grace period, retry delay, `wasActiveClose`, or `wasUserSwitch` label is used to invent causality.

## Normalized events

Lifecycle/bootstrap:

```text
BootstrapSeeded { observedRevision, activeTabId | null, anchorTabId | null }
WindowRemoved
```

`BootstrapSeeded.activeTabId` is live-validated adapter output, never session-only data. `observedRevision` is captured before the live read; a seed that completes after newer controller-visible events cannot overwrite them.

Chrome inputs:

```text
TabActivated { tabId }
TabRemoved { tabId, isWindowClosing, observedBackgroundAtBootstrap? }
TabReplaced { removedTabId, addedTabId, observedActive? }
TabCreated
TabMoved
TabAttached { tabId }
TabDetached { tabId }
TabUpdated { tabId, anchorStatus }
```

Restart-recovery input:

```text
ColdRemovalHint { tabId, matches }
```

`ColdRemovalHint` is explicitly a low-authority recovery hint. It reports whether the serialized `storage.session` read still named this removed tab as the previous active id. The controller considers it only when an unresolved removal candidate already exists from controller history; a mismatch clears that candidate.

Internal coordination/completion events remain `ReconciliationRequested`, `FocusCompleted`, and `ReconcileCompleted`.

## Controller-owned state

The controller owns:

- lifecycle phase (`unseeded`, `ready`, `closed`),
- event and activation revisions,
- trusted active and anchor ids or unknown,
- monotonic operation ids,
- one focus operation plus at most one latest pending focus intent,
- one reconciliation dirty bit plus at most one reconciliation operation,
- one narrowly scoped unresolved cold-removal candidate.

`RecoverFocusedAnchor` operations created from remove-first focus intent also carry a maximum activation revision. It permits at most the one post-remove activation currently observed when Chrome selects a replacement tab. It is not a timer and does not assert that the activation was Chrome-generated. A second activation makes the operation stale before any further dispatchable mutation.

The cold-removal candidate records the removed id, whether it was the known anchor, activation revision at removal, the count of later activations, and whether the recovery hint matched. It exists only to bridge lost active identity across worker restart; it is not a general close-classification state machine.

There is no controller lock set, focus barrier, activation timer map, pending-sync map, or grace-period classifier.

## Effect intents

`FocusKnownAnchor` maps directly to `adapter.activateTab(windowId, tabId)` and is the warm focus hot path. No storage read or full structural snapshot is deliberately placed before it.

`RecoverFocusedAnchor` is used when focus is justified but anchor identity is unknown/stale or the active anchor itself was removed. The effect runner performs bounded live structural recovery through the adapter/planner, then activates the validated anchor. For remove-first recovery it may retain ownership across one post-remove activation revision; a second activation supersedes unresolved recovery. The event router never performs special-case focus.

`RunReconciliation` reads the pure snapshot, calls `planReconciliation`, performs bounded adapter mutations while operation ownership is current, optionally post-validates structure, and returns `ReconcileCompleted`.

`ScheduleReconciliation` provides bounded follow-up after recoverable reconciliation outcomes. Its delay is never causality evidence.

## Core transition rules

### Warm active close

If `TabRemoved(A)` arrives in a ready controller while `activeTabId === A`, the controller clears active identity, marks structural dirtiness, supersedes ordinary reconciliation ownership if necessary, and immediately emits known-anchor focus when possible or focused-anchor recovery otherwise.

The direct known-anchor effect crosses the Chrome mutation boundary immediately. Focused-anchor recovery needs live structural work first. To avoid cancelling the product-required active-close handoff merely because Chrome emits its currently observed replacement activation after removal, that recovery can remain owned across one subsequent activation revision. A second activation is treated as newer explicit evidence and cancels unresolved recovery.

### Warm background close

If another trusted active id exists, removal never emits focus. Structural reconciliation is requested.

### Active anchor close

If the removed id equals trusted active and anchor ids, both identities are cleared and `RecoverFocusedAnchor` is emitted. The removed anchor id is never targeted. The one-activation ownership allowance above is required here because recovery cannot safely activate a removed anchor directly.

### Switch then close old

If `TabActivated(B)` is already visible before `TabRemoved(A)`, B is newer authoritative evidence and old A is treated as a background removal for focus purposes. The post-remove allowance does not apply because focus recovery was never justified.

### Cold remove before or around bootstrap identity

If an unseeded controller receives `TabRemoved(A)` while active identity is unknown, it records one unresolved candidate but emits no focus because normal-window authority has not been established.

There is a second startup race: top-level bootstrap may complete from post-removal live state before Chrome delivers the wake-triggering `onRemoved` callback. In that case the ready controller can have a seed-only active identity with `activationRevision === 0`. Because that bootstrap identity may postdate the removal, removing a different tab may still create the narrow cold-recovery candidate and consult the session hint. Once an actual `TabActivated` has advanced the activation revision, seed-only ambiguity no longer applies.

When a fresh bootstrap snapshot actually included the removed tab alongside a different active tab, the observation predates the removal and establishes it was background at that point. The runtime retains that limited evidence in memory until newer activation or detach events supersede it. A removal with this evidence and a known different active tab must not consult a stale session hint for cold focus recovery. If the snapshot did not contain the removed ID or the bootstrap was stale, the existing cold-removal recovery remains available.

After live normal-window verification:

- a session hint not equal to A clears the candidate;
- a matching hint can confirm it;
- one later activation is tolerated because it matches the currently characterized active-close replacement sequence;
- a second newer activation before recovery cancels the unresolved candidate;
- a confirmed ready candidate emits the ordinary controller focus intent, normally `RecoverFocusedAnchor` because stale bootstrap does not safely establish anchor identity.

The session store serializes the removal read ahead of a later replacement-activation write. Bootstrap seeding never overwrites an existing pre-wake hint; explicit `TabActivated` events advance it.

### Cold background close

If the pre-wake session hint identifies another active tab, the mismatching `ColdRemovalHint` clears the candidate and focus is not emitted.

### Cold switch-then-close-old

Current Chrome delivers activation B before removal A. The fresh controller therefore knows B before A is removed, and the serialized session hint advances to B before the removal read. A is not recovered as an active close.

If Chrome changes delivery so histories become indistinguishable, the limitation remains explicit; no timing heuristic is added.

### Repeated focus / structural races

Only one focus mutation is owned at a time; only the latest pending focus intent survives. Reconciliation requests during focus coalesce behind it. Structural events during reconciliation produce at most one follow-up. Operation ids and reconciliation `startedRevision` prevent stale completions from refreshing newer state. The one-activation allowance applies only to focused recovery that already arose from remove-first close intent; it does not turn arbitrary activations into focus intent.

### Cross-window movement

Source `TabDetached` invalidates matching identities and requests source reconciliation without close focus. Destination `TabAttached` independently requests destination reconciliation.

### Window removal

`TabRemoved(..., isWindowClosing: true)` emits no focus/reconciliation work. `WindowRemoved` is terminal. Runtime registry deletion invalidates outstanding bootstrap ownership, so a late live read cannot resurrect a removed window.

## Unavoidable ambiguity

After A has been removed, live Chrome can prove the current window type, tabs, and current active tab, but not A's former active state. A matching session hint is historical evidence, not proof of user intent.

Likewise, after a confidently observed remove-first active close, the first later activation can be Chrome's replacement selection or an observationally indistinguishable user activation. The production contract preserves active-close behavior across one such activation because real Chrome currently emits that replacement activation and active-anchor recovery otherwise cannot finish. A second activation supersedes unresolved recovery.

The policy preserves these limits:

- no timeout/grace-period classifier,
- no destructive structural mutation based only on session data,
- no router-level focus bypass,
- explicit newer distinguishable activation evidence wins,
- empirical event order is not promoted to a Chrome guarantee.

See ADR 0008 for the decision and `docs/chrome-event-model.md` for the evidence.

## Non-atomic adapter boundary

Controller ownership can prevent future stale operations and ignore stale completions, but cannot undo a Chrome mutation already dispatched inside a bounded adapter call. The effect runner checks ownership before operations and between multi-step mutations; later authoritative events/live snapshots recover from residual races.

## Validation

This production contract is covered by:

- deterministic reducer tests for active/background/anchor/switch/repeated close behavior,
- focused regression tests for active-anchor replacement activation and second-activation supersession,
- cold-bootstrap tests including the bootstrap-wins-before-removal race,
- production controller/effect-runner tests,
- PR #22 adversarial lifecycle/focus/scheduling/rejection/stale-completion coverage, updated only where ADR 0008 deliberately changes the first post-remove activation boundary while preserving second-activation supersession,
- runtime registry/bootstrap/lifecycle/cross-window tests,
- adapter bootstrap validation tests,
- session serialization tests,
- real-Chrome warm and cold-wake characterization,
- product E2E through the compiled `dist/src/background.js` using browser-level target closes.
