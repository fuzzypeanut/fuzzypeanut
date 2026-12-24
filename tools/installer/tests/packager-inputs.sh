#!/usr/bin/env bash
# Exercise both the ordinary packager and Calendar's single public contract input, without real keys.
set -euo pipefail
cd "$(dirname "$0")/../../.."
source tools/installer/components.sh
python_image=$(sed -n 's/^python_image=//p' tools/installer/suite.sh)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
owner="$work/runtime"
mkdir -p "$owner"/{ca,operator,sources} "$work"/{contacts,calendar,documents}
touch "$owner/ca"/{publisher.key,index.key} "$owner/operator/publisher-trust.json"
touch "$work"/{contacts,calendar,documents}/Dockerfile "$work/contacts/package.py"
echo public > "$work/contacts/contact-suggestions.openapi.json"
export FP_COMPONENT_DIR_CALENDAR="$work/calendar" FP_COMPONENT_DIR_DOCUMENTS="$work/documents"
export FP_COMPONENT_DIR_CONTACTS="$work/contacts"
for app in calendar documents; do
    incoming="$owner/sources/.incoming-$app"
    mkdir -p "$incoming/blobs"
    touch "$incoming/main.js" "$work/$app/$app"
    cat >"$work/$app/package.py" <<'PROBE'
from pathlib import Path
import os
import sys

assert not Path("/owner").exists() and not Path("/components").exists()
assert os.statvfs("/app").f_flag & os.ST_RDONLY
assert os.statvfs("/publisher.key").f_flag & os.ST_RDONLY
assert Path("/main.js").is_file() and Path("/trust.json").is_file()
if Path("/app/calendar").exists():
    contract = Path(sys.argv[sys.argv.index("--contacts-contract") + 1])
    assert contract.read_text().strip() == "public" and os.statvfs(contract).f_flag & os.ST_RDONLY
else:
    assert Path("/app/documents").exists() and not Path("/contacts.json").exists()
Path("/blobs/probed").touch()
sys.exit(1)  # No partial stage may be published.
PROBE
    if publish_component "$app" 1.0.0 fixture amd64 "$owner" "$owner/ca/publisher.key" test >"$work/log" 2>&1; then
        echo "Published a failed $app stage" >&2
        exit 1
    fi
    [[ -f "$incoming/blobs/probed" && ! -e "$owner/sources/local" ]] || { cat "$work/log" >&2; exit 1; }
done
echo 'PASS isolated application packagers and refusal of partial stages'
