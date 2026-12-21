# Contributing

ZeuTab has one focused job: maintain a native New Tab anchor at the right edge of each normal Chrome window. Keep changes aligned with the [behavior contract](docs/behavior-contract.md).

## Report a bug

Search existing issues first. Include the ZeuTab version, Chrome version, operating system, exact steps, expected behavior and actual behavior. Mention relevant tab groups, pinned tabs or other tab-management extensions. Share a screen recording only if it helps, and remove private tabs, URLs and account information. Report security issues privately as described in [SECURITY.md](SECURITY.md).

## Propose a change

For substantial behavior or architecture changes, open an issue first so the need and trade-offs can be discussed. Small documentation fixes and reproducible bug fixes can be proposed directly.

1. Fork the repository and create a branch.
2. Follow the [development setup](README.md#development).
3. Add a regression test for behavior changes when reasonably possible.
4. Run lint, strict TypeScript checks for both the worker and consent page (`npm run typecheck`), unit tests and relevant real-browser tests. Use the release-artifact test when changing packaging or runtime behavior.
5. Open a pull request explaining the problem, the change, tests actually run, and any known limitations.

Keep unrelated refactors and dependency updates separate. Review all generated or AI-assisted changes yourself; do not include secrets or personal browser data.

See [testing strategy](docs/testing-strategy.md) and [architecture](docs/architecture.md) for details.
