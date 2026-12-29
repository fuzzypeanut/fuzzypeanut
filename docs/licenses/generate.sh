#!/usr/bin/env bash
# Regenerate the third-party license inventory. Runs Cargo and Python in pinned containers.
# Downloads crate metadata from crates.io and license fields from pypi.org; sends nothing else.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/cargo" "$work/cargo-home"
rust=rust@sha256:391b75c3f92c9be38199a8c5b93a4e05394f1b33e288aac99f327706f918a578
python=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
docker run --rm --user "$(id -u):$(id -g)" -e CARGO_HOME=/cargo -v "$work/cargo-home:/cargo" \
    -v "$PWD:/src:ro" -v "$work/cargo:/out" "$rust" sh -ec '
    for manifest in /src/components/*/Cargo.toml /src/components/sdk-rust/office-provider/Cargo.toml; do
        component=$(basename "$(dirname "$manifest")")
        cargo metadata --locked --format-version 1 --manifest-path "$manifest" \
            --filter-platform x86_64-unknown-linux-musl >"/out/$component.json"
    done'
cat components/*/tests/*requirements.lock components/deploy/tests/protocol.requirements contracts/conformance/requirements.lock \
    contracts/conformance/generator-requirements.lock |
    grep -oE '^[A-Za-z0-9_.-]+==[^ ;\\]+' | sort -u >"$work/pins.txt"
docker run --rm -v "$work:/w" "$python" python -I -c '
import json, urllib.request
rows = []
for line in open("/w/pins.txt"):
    name, version = line.strip().split("==")
    info = json.load(urllib.request.urlopen(f"https://pypi.org/pypi/{name}/{version}/json", timeout=30))["info"]
    rows.append([name, version, info.get("license_expression") or (info.get("license") or "").strip().partition("\n")[0].strip()[:60]
        or ";".join(c.split("::")[-1].strip() for c in info.get("classifiers", []) if c.startswith("License"))])
json.dump(rows, open("/w/pypi.json", "w"))'
docker run --rm --network none --user "$(id -u):$(id -g)" -v "$PWD:/src" -v "$work:/w:ro" "$python" \
    python -I /src/docs/licenses/inventory.py /src /w/cargo /w/pypi.json /src/docs/licenses
