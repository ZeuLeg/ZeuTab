# Changelog

## 1.2.0 — release candidate (not published)

- Reimplemented the extension's runtime in strict TypeScript, with native ES modules, no runtime npm dependencies, and a per-window controller.
- Added explicit local consent and withdrawal controls; regular windows only, with Incognito excluded in the manifest.
- Preserve New Tabs with unknown or possible Back/Forward history, including tabs reached by going Back; only positively identified fresh duplicates may be removed.
- Preserve pinned, grouped and Split View tabs; handle tab replacement and cross-window movement conservatively.
- Reduce unnecessary populated-window reads for harmless content-tab metadata updates while retaining the structural and focus paths.
- Qualify the actual extension ZIP on Chrome 115 and current stable Chrome, with deterministic packaging and version consistency checks.

The previous private store version and the final store submission must be verified in the Developer Dashboard before release. No store publication is implied by this entry.
