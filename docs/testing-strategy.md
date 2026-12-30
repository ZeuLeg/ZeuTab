# ZeuTab Testing Strategy

## Goal

Tests are part of ZeuTab's design. The suite must detect incorrect Chrome assumptions, race conditions, lifecycle/restart failures, ownership mistakes, and behavior-contract regressions before users encounter them.

## Principles

1. Derive tests from `docs/behavior-contract.md`, architecture invariants, real platform evidence, and regression history.
2. Reproduce integration bugs with a regression first when practical.
3. Prefer deterministic pure tests for domain logic and real Chrome for platform behavior.
4. Do not make mocks more convenient than real Chrome.
5. Keep implementation and adversarial validation perspectives separate where practical.
6. Use production `MutationOutcomeKind` as the only semantic mutation vocabulary.
7. Never claim a test passed unless it was actually executed.
8. If browser event ordering matters, exercise browser/user-level close behavior rather than relying only on extension-initiated `chrome.tabs.remove()`.

## Test layers

### 1. Pure unit / generated tests

Vitest runs the unit suite against the freshly compiled JavaScript in `dist/src` (not transformed TypeScript source). Real-browser tests continue to use the native Node.js test runner.

Cover:

- anchor classification,
- reconciliation planning,
- mutation retry semantics,
- normalized controller transitions,
- stale operation/revision behavior,
- close/focus ambiguity policy,
- cold-removal recovery transitions,
- `background.js` entry-point registration, fail-closed pre-consent gating, serialized toolbar status updates, and future `CONSENT_VERSION` mismatch behavior (`tests/background.test.js`),
- manifest, EN/TR locale, compiled runtime forbidden-primitive, and storage/doc disclosure invariants (`tests/privacy-contract.test.js`).

Generated planner/controller exploration remains deterministic and replayable. `fast-check` is still deferred because the existing finite/generated state exploration provides reproducible counterexamples without adding a dependency; reassess if future asynchronous model-command coverage would materially improve diagnosis.

### 2. Chrome adapter boundary tests

Required coverage includes:

- pure `readWindowSnapshot(windowId)` normalization,
- bulk structural routing identity,
- `readWindowBootstrap(windowId)` and `readNormalWindowBootstraps()` using populated live windows,
- active identity validated separately from the pure structural snapshot,
- malformed/no/multiple-active live bootstrap failing closed,
- direct `activateTab` hot-path behavior and returned identity validation,
- target revalidation before destructive structural mutations,
- committed New Tab eligibility, survivor preservation, and revalidation on each duplicate-removal retry,
- bounded orphan-anchor confirmation, including a window receiving a new tab while confirmation is pending,
- documented transient edit conflict and bounded exhaustion,
- missing tab/window/fatal mappings,
- delayed and non-atomic completion cases.

### 3. Controller contract tests

The pure reducer covers:

- active non-anchor close,
- background close,
- active anchor close,
- switch A -> B then close old A,
- repeated active closes,
- stale known anchor and one-shot recovery,
- focus/reconciliation ownership,
- structural coalescing,
- stale operation and revision completions,
- cross-window detach/attach semantics,
- bootstrap staleness,
- every canonical mutation outcome,
- terminal window removal,
- cold remove before bootstrap identity,
- matching/mismatching session recovery hint,
- one post-removal replacement activation,
- later activation invalidating unresolved cold recovery.

Empirical Chrome order is represented as test input, not encoded as a documented platform guarantee.

### 4. Production controller / effect-runner tests

Exercise the real `WindowController` with deterministic adapter doubles and scheduler control. Preserve the adversarial suites introduced during controller hardening, including:

- lifecycle and stale async completions,
- focus ownership/supersession,
- reconciliation scheduling,
- rejected adapter promises,
- operation ownership checks around multi-step effects,
- non-cancellable already-dispatched mutation boundaries.

### 5. Runtime integration tests

`tests/window-controller-runtime.test.js` protects the production cutover boundary:

- one controller per live normal window,
- active identity seeded from validated bootstrap observation,
- newer controller-visible activation invalidating stale seed identity,
- provisional unknown/non-normal windows remaining mutation-inert,
- late bootstrap completion unable to resurrect a removed window,
- independent source/destination routing for detach/attach,
- cold-wake matching session hint reaching the controller rather than bypass focus logic,
- background and switch-then-close-old avoiding focus theft,
- replacement activation not erasing a valid remove-first recovery candidate.

The additional cutover-adversarial runtime suite protects malformed-bootstrap retryability, session failure isolation, and removed-window terminality.

### 6. Session recovery tests

`tests/window-controller-session.test.js` verifies that `storage.session` remains lower-authority recovery data while avoiding restart races:

- bootstrap seeding does not overwrite a pre-wake hint,
- explicit activation advances the hint,
- per-window operations are serialized,
- a removal read queued before replacement activation observes the prior hint,
- window cleanup is ordered.

### 7. Lifecycle tests

Cover full loss of worker globals and rebuild from live observations/session hints:

- cold worker start,
- existing normal windows,
- malformed active bootstrap,
- events during bootstrap,
- stale seed application,
- new-window type verification,
- window removed during bootstrap,
- multiple windows retaining correct routing identity,
- worker idle/wake.

Unknown/non-normal windows must not mutate before live type verification.

### 8. Real Chrome event characterization

`npm run test:event-model` runs the warm and cold-wake characterization fixtures, the real-Chrome worker-harness lifecycle regression, and the browser restart / session restore / reopen characterization:

- `e2e/chrome-worker-harness-characterization.e2e.test.mjs`,
- `e2e/chrome-event-characterization.e2e.test.mjs`,
- `e2e/chrome-cold-wake-characterization.e2e.test.mjs`,
- `e2e/chrome-session-restore-characterization.e2e.test.mjs` (positive fresh-birth control, `restore_on_startup: 1` restart restore, `Ctrl+Shift+T` probe, and explicit `chrome.sessions.restore()` reopen).

Required evidence includes:

- browser-level active close,
- browser-level background close,
- active anchor close,
- switch then immediate old-tab close,
- repeated active closes,
- within-window/cross-window movement,
- natural worker idle/wake,
- cold-wake active close with both persisted prior-active hint and post-removal live active observation,
- browser restart (`restore_on_startup: 1`) and tab reopen (`Ctrl+Shift+T` / `chrome.sessions.restore()`) `tabs.onCreated` payload shape and Back/Forward history retention.

`docs/chrome-event-model.md` distinguishes official guarantees from empirical drift assertions.

The real-Chrome harness treats service-worker target visibility and extension validity as separate states. A previously registered Manifest V3 worker may legitimately have no current DevTools `service_worker` target while dormant. `findWorker()` is therefore observational only. When a harness-owned operation such as direct extension evaluation actually requires an extension execution context, the harness uses bounded test-only CDP registration discovery plus `ServiceWorker.startWorker(scopeURL)` and then reacquires the worker target. It does not create a synthetic tab as a generic wake mechanism and does not keep the worker alive.

That deliberate execution-context restoration must not be used to prove the lifecycle transition under test. In cold-wake scenarios, the worker is first observed alive, allowed to become naturally idle, and then the browser event under test must make a worker target reappear before any harness-owned extension evaluation occurs. The dedicated worker-lifecycle probe intentionally registers no tab listeners, naturally idles, and protects the distinction between a dormant-but-valid extension and a failed extension load.

CDP reference for the test-only control mechanism: <https://chromedevtools.github.io/devtools-protocol/tot/ServiceWorker/#method-startWorker>.

### 9. Product E2E against production entry point

`npm run test:product-e2e` loads the real unpacked ZeuTab extension (`dist/` by default, or `ZEUTAB_EXTENSION_PATH`) and executes `src/background.js` across three suites:

- `e2e/zeutab.e2e.test.mjs`,
- `e2e/anchor-creation-guard.e2e.test.mjs`,
- `e2e/session-restore-guard.e2e.test.mjs`.

Scenarios include:

- fresh-install consent flow, OFF toolbar badge/title before consent, consent withdrawal, and re-enablement,
- startup convergence,
- native title-only updates in a settled window, counting populated window reads in the production worker with a positive instrumentation control,
- moved anchor restoration,
- duplicate anchor cleanup,
- anchor navigation replacement,
- Back-to-New-Tab identity and Forward history preservation (including stale-proof cold wake),
- synchronous registration of the native `tabs.onReplaced` listener before consent; deterministic runtime tests exercise identity replacement, stale lookup, focus/hint updates, and old-ID notification races. The production browser E2E does not manufacture a native prerender replacement event (Chrome has no public extension API to force this event), so registration and ordinary browser regressions are verified separately from replacement payload handling,
- browser-level active non-anchor close,
- browser-level background close,
- browser-level switch-then-close-old,
- natural worker idle followed by browser-level cold active close,
- browser-level active anchor close,
- cross-window movement and orphan-window cleanup convergence,
- pinned New Tab and user tab-group preservation,
- real Split View preservation and unsplit behavior on Chrome 155+ (explicitly skipped on Chrome `< 155` where `chrome.tabs.createSplit` is unavailable; skipped subtests are reported as skipped, never counted as PASS),
- redirect/override safety limit after three consecutive background creations (`e2e/anchor-creation-guard.e2e.test.mjs`),
- history-bearing New Tab preservation across browser restart (`restore_on_startup: 1`) and `chrome.sessions.restore()` (`e2e/session-restore-guard.e2e.test.mjs`),
- manifest-enforced incognito exclusion and isolation of a synthetic private browser context.

The close tests intentionally use CDP browser-target close where event ordering is part of the behavior under test.

The deterministic metadata workload uses the production runtime and Chrome adapter with a mocked Chrome API: 100 isolated metadata events against a settled 51-tab window. Before the optimization it required 100 populated window reads (5,100 returned tab records); the regression gate requires zero populated reads and no browser mutations. Separate tests retain reconciliation for structural, mixed, unknown, fresh, anchor and unverified-window events. The native Chrome gate requires ten title-only events and zero populated reads. These are API-work counts, not elapsed-time, CPU, memory or battery measurements.

### 10. Packaged release-artifact qualification

`npm run test:release-artifact` qualifies the extension that `npm run package` would distribute rather than treating source-tree product E2E as proof of package correctness.

The release gate:

1. creates the real `zeutab.zip` with the repository packaging command;
2. requires the archive file set to exactly match the TypeScript-to-JavaScript module mapping and the production asset paths (`manifest.json`, `icons/`, `_locales/`, `ui/`);
3. byte-compares each packaged module with the current clean build and each packaged asset with its source file; CI builds from an exact checkout;
4. rejects removed pre-cutover runtime modules, forbidden manifest keys, and development-only material;
5. validates the packaged manifest (including explicit incognito exclusion and `minimum_chrome_version >= 102`), declared `ui/consent.html` assets and `data-message` keys, all packaged locales (`en` and `tr` required, exact key parity, non-empty strings, manifest length bounds, `consentLanguage`, and localized `consentPrivacyUrl`), and the full static runtime import closure rooted at `src/background.js` ∪ `src/consent-page.js`;
6. scans packaged `src/*.js` for forbidden network/remote-code/`chrome.storage.sync` primitives and checks storage key declarations (`consentVersion`, `onboardingShown`, `windowState:`, `anchorCreation:`) against `STORE.md` and `docs/behavior-contract.md`;
7. extracts the ZIP into a fresh isolated temporary directory (and in CI with `--verify-without-dist`, deletes `dist/` and asserts its absence before running E2E); and
8. runs all three product E2E suites (`zeutab.e2e.test.mjs`, `anchor-creation-guard.e2e.test.mjs`, `session-restore-guard.e2e.test.mjs`) with `ZEUTAB_EXTENSION_PATH` pointing to that extracted directory, asserting that child stdout prints the exact extracted `extensionPath` marker for each suite so a release-artifact run cannot silently fall back to repository runtime files.

Built-tree product E2E and packaged-artifact E2E are intentionally separate evidence layers. The former proves the checked-out production entry path; the latter additionally proves package composition, revision identity, extraction, loadability, and behavior of the artifact contents.

Chrome automation in this repository loads the extracted ZIP directory as an unpacked extension. It does not directly install a Chrome Web Store ZIP/CRX or exercise the Web Store-managed update mechanism. Those lifecycle paths must not be claimed as tested unless future infrastructure can exercise them faithfully without substituting an unpacked reload.

### 11. Stress / future extensions

Useful larger suites include repeated active closes, rapid create/close cycles, repeated cross-window movement, transient edit conflicts, focus supersession storms, and delayed stale-completion storms. Add normal-CI stress only when runtime cost remains reasonable.

## Browser compatibility gate

The API floor is Chrome 102 because `storage.session` was introduced in that release. Extension API calls also reset service-worker lifetime timers starting in Chrome 110. ZeuTab conservatively declares Chrome 115 as its supported minimum: it is an older milestone with a reproducibly available Chrome for Testing build (115.0.5790.170). CI runs the event characterization and extracted-package product E2E (`--verify-without-dist`) on that exact minimum milestone in addition to current stable. Each run checks the actual browser version against the manifest via `scripts/check-chrome-version.mjs`; the minimum job rejects a silent fallback to a newer version. The old test browser is used only with isolated synthetic fixtures, not for real browsing. Compatibility evidence is for the tested versions and Linux automation environment; keep Chrome updated, and do not infer independent qualification of every intervening patch, OS, or other Chromium browser.

Official references:
- <https://developer.chrome.com/docs/extensions/reference/api/storage/>
- <https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle/>
- <https://developer.chrome.com/docs/extensions/reference/manifest/minimum-chrome-version>
- <https://googlechromelabs.github.io/chrome-for-testing/>

## Static verification

Current CI includes:

- package install,
- Chrome binary version verification (`scripts/check-chrome-version.mjs`),
- dependency audit (`npm audit --audit-level=moderate`),
- icon/package asset check,
- ESLint,
- strict TypeScript checking (including compile-time contract checks),
- full Vitest suite (including `tests/background.test.js` entry-point/consent-version checks and `tests/privacy-contract.test.js` shift-left manifest/locale/code/disclosure checks),
- real-Chrome event characterization (all 4 suites in `test:event-model`),
- built-tree real-Chrome product E2E (all 3 suites in `test:product-e2e`),
- packaged release-artifact validation and real-Chrome product E2E from the isolated extracted release root with `--verify-without-dist`.

Production TypeScript is checked in strict mode, with additional checks for unchecked indexed access, exact optional properties, return paths, switch fallthrough, overrides, index-signature access, and unused declarations/parameters. ESLint rejects explicit `any` and non-null assertions in project TypeScript. The worker project (`tsconfig.json`) exposes WebWorker globals only; the consent-page project (`tsconfig.ui.json`) exposes DOM globals only. Shared modules are compiled with the same language and strictness settings. Separate no-emit type tests check these boundaries, including errors that must remain errors. `skipLibCheck` stays enabled for third-party declaration files; production source and type tests are still checked. The unit suite imports the emitted JavaScript, preserving runtime regression coverage. A repo-wide Prettier gate remains a separate decision.

## Regression policy

Put each confirmed bug in the lowest layer that faithfully reproduces it. If the bug depends on Chrome event/lifecycle behavior, add or update a real-Chrome regression rather than relying only on a mock.

A mocked passing test never substitutes for real Chrome when the architectural assumption is browser-defined.

## Legacy runtime cleanup coverage gate

Deleting a pre-cutover test is allowed only after identifying the behavior it protected and the surviving production-path coverage for the same invariant. Cleanup must not reduce product-contract coverage merely to reduce file count.

For the Issue #27 cleanup, the surviving suite must continue to protect at minimum:

- active-close focus handoff,
- background-close no-focus-steal behavior,
- switch-then-close-old behavior,
- duplicate/move/navigation reconciliation,
- cross-window movement,
- transient mutation handling and bounded recovery,
- restart/cold-wake recovery,
- stale ownership and stale async completion rejection,
- removed-window terminality.

The cleanup is not ready for review until all of the following are actually executed and green on the final head:

- `npm run lint`,
- full Vitest suite, including all surviving controller/runtime/adversarial/bootstrap/session coverage,
- full warm + cold-wake real-Chrome characterization via `npm run test:event-model`,
- production product E2E via `npm run test:product-e2e`,
- GitHub Actions CI.

Final diff review must additionally verify:

- `background.js` remains the single synchronous production event entry path,
- no removed source/test module has a surviving importer or stale current-state documentation reference,
- structural snapshots remain pure and `reconcile-plan.js` remains the structural-policy source,
- `window-controller-contract.js` remains transition-policy source and `MutationOutcomeKind` remains canonical,
- session hints do not bypass the controller or gain authority,
- ADR 0008 cold-removal policy and ADR 0009 removed-window terminality are unchanged,
- package scripts and the Web Store package tree contain only current production sources,
- historical ADRs remain historical rather than being rewritten to hide the migration sequence.
