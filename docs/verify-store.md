# Compare ZeuTab with Chrome Web Store

For 1.2.0, use the [source that produced the package](https://github.com/ZeuLeg/ZeuTab/tree/aa37f4250c05d19df785d1ff4e86865a76d1d7df) and the [successful CI run](https://github.com/ZeuLeg/ZeuTab/actions/runs/50803051623). The comparison script lives on main because it was added after 1.2.0.

From the repository root on Linux with Git, Node.js 24, npm, Python 3 and curl, use a fresh worktree so your current files stay untouched. These steps create a temporary directory and do not install the extension.

```bash
set -e
work=$(mktemp -d)
git worktree add --detach "$work/source" aa37f4250c05d19df785d1ff4e86865a76d1d7df
(
  cd "$work/source"
  npm ci
  npm run package
  echo '5261294271f9b8b4fb9fd50f3304aebde064838459964ede817a343b9f919cc0  zeutab.zip' | sha256sum -c -
)
curl --fail --location --proto '=https' --output "$work/store.crx" \
  'https://clients2.google.com/service/update2/crx?response=redirect&prodversion=150.0.0.0&acceptformat=crx3&x=id%3Dledajppmmfoidadoeiemakaahiecabdc%26uc'
python3 scripts/verify_store.py "$work/source/zeutab.zip" "$work/store.crx"
git worktree remove "$work/source"
```

The update service returns the current compatible build and may stop serving 1.2.0. For later versions, use their matching source and checksum. A different version is expected to fail this comparison. The temporary CRX stays in `$work`. If a step fails, inspect the worktree before removing it.

The ZIP hash covers the unsigned package. Chrome adds `_metadata/verified_contents.json` and a Google update URL. The script ignores that metadata file, checks the exact update URL, compares parsed manifests and checks all other files byte for byte. It does not authenticate a CRX signature or audit the code.

On 2026-12-22 all 22 non-manifest files and the normalized manifest matched the 1.2.0 download. Rebuilding with Node.js 24.24.0 and npm 11.21.3 in UTC and Europe/Istanbul produced identical ZIPs.
