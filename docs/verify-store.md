# Compare ZeuTab with Chrome Web Store

The current published Chrome Web Store package, **1.2.2**, was independently compared on 2026-12-25 with a fresh build from its exact source commit and the GitHub Actions package.

| Store version | Source commit | Successful CI run | SHA-256 of unsigned `zeutab.zip` |
| --- | --- | --- | --- |
| 1.2.2 | [ba1cac4](https://github.com/ZeuLeg/ZeuTab/tree/ba1cac486ec30583753feeb6a8cd8aa0144ead4d) | [51404069472](https://github.com/ZeuLeg/ZeuTab/actions/runs/51404069472) | `ec03100b5367362967fe7000283967abd3b3c93e87500c662e666d8bf565bba3` |
| 1.2.0 (historical) | [aa37f42](https://github.com/ZeuLeg/ZeuTab/tree/aa37f4250c05d19df785d1ff4e86865a76d1d7df) | [50803051623](https://github.com/ZeuLeg/ZeuTab/actions/runs/50803051623) | `5261294271f9b8b4fb9fd50f3304aebde064838459964ede817a343b9f919cc0` |

The comparison script lives on main because it was added after 1.2.0. The 1.2.2 build was reproduced with Node.js 24.24.0 and npm 11.21.3, and the rebuilt archive was identical to the `zeutab-store-package` [CI artifact](https://github.com/ZeuLeg/ZeuTab/actions/runs/51404069472/artifacts/17692973389). GitHub's reported SHA-256 of the **outer artifact archive** was also verified: `1ccdd5a44ba9e1d4b4af4521a77f3fcd557cbf2c058f8f5c628c4f252066c6c4`. That archive contains the unsigned `zeutab.zip` shown in the table.

## Reproduce the current release

From the repository root on Linux with Git, Node.js 24, npm, Python 3 and curl, use a fresh worktree so your current files stay untouched. These steps create a temporary directory and do not install the extension.

```bash
set -e
work=$(mktemp -d)
git worktree add --detach "$work/source" ba1cac486ec30583753feeb6a8cd8aa0144ead4d
(
  cd "$work/source"
  npm ci
  npm run package
  echo 'ec03100b5367362967fe7000283967abd3b3c93e87500c662e666d8bf565bba3  zeutab.zip' | sha256sum -c -
)
curl --fail --location --proto '=https' --output "$work/store.crx" \
  'https://clients2.google.com/service/update2/crx?response=redirect&prodversion=150.0.0.0&acceptformat=crx3&x=id%3Dledajppmmfoidadoeiemakaahiecabdc%26uc'
python3 scripts/verify_store.py "$work/source/zeutab.zip" "$work/store.crx"
git worktree remove "$work/source"
```

The update service returns the current compatible build and may stop serving 1.2.2. When checking a later version, use its exact matching source commit and checksum. A different version is expected to fail this comparison. The temporary CRX stays in `$work`. If a step fails, inspect the worktree before removing it.

The ZIP hash covers the unsigned package, not the signed CRX or outer CI archive. Chrome adds `_metadata/verified_contents.json` and a Google update URL. The script ignores that metadata file, checks the exact update URL, compares parsed manifests and checks all other files byte for byte. This is a payload comparison only: it does not authenticate a CRX signature, Chrome's verification metadata, or audit the code.

On 2026-12-25 all 22 non-manifest files and the normalized manifest matched the 1.2.2 download. On 2026-12-22 the same result was confirmed for 1.2.0; rebuilding that version with Node.js 24.24.0 and npm 11.21.3 in UTC and Europe/Istanbul produced identical ZIPs.
