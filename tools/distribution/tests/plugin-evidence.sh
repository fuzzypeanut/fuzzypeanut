#!/usr/bin/env bash
# Use an actual single-architecture candidate to prove detached evidence is checked before signing.
set -euo pipefail
[[ $# == 3 ]] || { echo 'Usage: plugin-evidence.sh IMAGE ARCH DIRECTORY' >&2; exit 2; }
tools=$(cd "$(dirname "$0")/.." && pwd -P)
docker run --rm -i --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
    --user "$(id -u):$(id -g)" --tmpfs /tmp:rw,nosuid,nodev,noexec,size=32m \
    -v "$tools:/tools:ro" -v "$(realpath "$3"):/native:ro" \
    python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7 python -I - "$1" "$2" <<'PY'
import json
from pathlib import Path
import shutil
import sys
import tarfile
sys.path.insert(0, "/tools")
from describe_image import describe

name, arch = sys.argv[1:]
prefix = Path("/native") / name
scratch = Path("/tmp") / name
report = scratch.with_suffix(".vulnerabilities.json")
notices = scratch.with_suffix(".notices.tar")
for dest in (report, notices):
    shutil.copyfile(prefix.parent / dest.name, dest)

def inspect():
    return describe(prefix.with_suffix(".oci.tar"), arch, prefix.with_suffix(".revision").read_text().strip(), scratch)

def refuse(reason):
    try:
        inspect()
    except ValueError as error:
        if reason not in str(error):
            raise
    else:
        raise SystemExit(f"Expected refusal: {reason}")

if inspect() != prefix.with_suffix(".digest").read_text().strip():
    raise SystemExit("Wrong native image digest")
scan = report.read_bytes()
for reason in ("different image", "lacks a Rust inventory", "blocking finding"):
    data = json.loads(scan)
    if reason == "different image":
        data["Metadata"]["ImageID"] = "sha256:" + "0" * 64
    elif reason == "lacks a Rust inventory":
        data["Results"] = []
    else:
        data["Results"][0]["Vulnerabilities"] = [{"Severity": "HIGH"}]
    report.write_text(json.dumps(data))
    refuse(reason)
report.write_bytes(scan)
with tarfile.open(notices, "w"):
    pass
refuse("Notice archive differs")
print(f"PASS {arch} image and detached evidence, including four negative cases")
PY
