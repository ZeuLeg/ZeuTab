"""Compare a locally built ZeuTab ZIP with a Chrome Web Store CRX3 payload."""
import argparse
import json
from pathlib import Path
from zipfile import ZipFile

UPDATE_URL = "https://clients2.google.com/service/update2/crx"
METADATA = "_metadata/verified_contents.json"


def members(archive):
    names = [item.filename for item in archive.infolist() if not item.is_dir()]
    if len(set(names)) != len(names):
        raise ValueError("duplicate archive entry")
    return set(names)


def compare(local, store):
    expected, actual = members(local), members(store) - {METADATA}
    if "manifest.json" not in expected or actual != expected:
        raise ValueError(f"file list mismatch: {sorted(expected ^ actual)}")
    for name in sorted(expected - {"manifest.json"}):
        if local.read(name) != store.read(name):
            raise ValueError(f"content mismatch: {name}")
    source = json.loads(local.read("manifest.json"))
    published = json.loads(store.read("manifest.json"))
    if published.pop("update_url", None) != UPDATE_URL:
        raise ValueError("unexpected Chrome update URL")
    if json.dumps(source, sort_keys=True) != json.dumps(published, sort_keys=True):
        raise ValueError("manifest mismatch")
    return source["version"], len(expected) - 1


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("zip", type=Path)
    parser.add_argument("crx", type=Path)
    args = parser.parse_args()
    with args.crx.open("rb") as stream:
        if stream.read(8) != b"Cr24\x03\x00\x00\x00":
            parser.error("expected a Chrome CRX3 file")
    with ZipFile(args.zip) as local, ZipFile(args.crx) as store:
        version, count = compare(local, store)
    print(f"ZeuTab {version}: {count} files match byte for byte. Manifest matches after removing update_url.")
    print("Payload comparison only. CRX signatures and Chrome verification metadata were not verified.")


if __name__ == "__main__":
    main()
