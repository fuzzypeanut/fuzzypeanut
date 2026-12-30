#!/usr/bin/env bash
# The hosting engine gate of the platform release (tools/distribution/mail-gate.sh), with a stand-in for Mail's tool,
# and the image list, which must never name an engine image. Needs bash, tar and python3, no network.
set -euo pipefail
cd "$(dirname "$0")/../../.."
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT

# Independent of Mail's tool: what the platform builds and publishes is exactly this, one line for each image. A new
# image needs a change here, and an engine or its agent does not belong here (PRD 0093 E-26).
images=$(awk '!/^#/ && NF { print $1 }' tools/distribution/images.tsv | sort | paste -sd' ')
expected='audit authorization calendar contacts deployment-controller documents files fp-auth gateway identity mail object-storage presentations registry shell spreadsheets'
[[ "$images" == "$expected" ]] || { echo "images.tsv holds other images: $images" >&2; exit 1; }
if grep -niE 'postfix|dovecot|rspamd|engine' tools/distribution/images.tsv; then
    echo 'images.tsv names a hosting engine.' >&2
    exit 1
fi

source tools/distribution/mail-gate.sh
fail() { printf 'Error: %s\n' "$*" >&2; exit 1; }
py() { python3 -B "$@"; }
# mail_engine_gate has a variable named work of its own, which hides this script's while it runs.
pinned=$work/tree cache=$work/run/pins
component_source() {
    [[ "$1" == mail && -z "${FP_COMPONENT_DIR_MAIL:-}" && "$XDG_CACHE_HOME" == "$cache" ]] || return 1
    [[ -d "$pinned" ]] && printf '%s\n' "$pinned"
}
export FP_COMPONENT_DIR_MAIL=/a/local/checkout

mkdir -p "$work/tree/tools/engine" "$work/artifacts/amd64" "$work/image"
printf '{"imageLayoutVersion": "1.0.0"}' >"$work/image/oci-layout"
tar -cf "$work/artifacts/amd64/mail.oci.tar" -C "$work/image" .
touch "$work/artifacts/amd64/mail."{notices.tar,vulnerabilities.json,main.js}
# The stand-in checks what it is given and ends with the code in the file "code".
cat >"$work/tool.py" <<'EOF'
import pathlib, sys
command, root, image, *rest = sys.argv[1:]
assert command == "release-gate" and pathlib.Path(root, "tools/engine/images.py").is_file()
assert pathlib.Path(image, "oci-layout").is_file(), "the image must be an unpacked directory"
names = [pathlib.Path(p).name for p in rest]
assert names == ["mail.notices.tar", "mail.vulnerabilities.json", "mail.main.js", "installer", "distribution", "deploy", "compat"], names
assert all(pathlib.Path(p).exists() for p in rest), rest
print("said", "something")
sys.exit(int(pathlib.Path(root, "code").read_text()))
EOF
cp "$work/tool.py" "$work/tree/tools/engine/images.py"

run() { rm -rf "${work:?}/run"; (mail_engine_gate "$work/artifacts" amd64 "$work/run") >"$work/out" 2>&1; }
accepted() { echo "$1" >"$work/tree/code"; run || { cat "$work/out" >&2; echo "Refused: exit $1" >&2; exit 1; }; }
refused() { if run; then echo "Accepted: $1" >&2; exit 1; fi; grep -qF -- "$2" "$work/out" || { cat "$work/out" >&2; exit 1; }; }
accepted 0
accepted 3
for code in 1 2 4 125 137; do
    echo "$code" >"$work/tree/code"
    refused "exit $code" 'names a hosting engine that is not cleared, or could not be read'
done
echo 3 >"$work/tree/code"
rm "$work/tree/tools/engine/images.py"
refused 'a Mail commit without the tool' 'has no engine gate'
cp "$work/tool.py" "$work/tree/tools/engine/images.py"
mv "$work/tree" "$work/away"
refused 'no pinned Mail commit' 'Could not get the pinned Mail commit'
mv "$work/away" "$work/tree"
printf 'no archive' >"$work/artifacts/amd64/mail.oci.tar"
refused 'an image that is no archive' 'Could not unpack'
tar -cf "$work/artifacts/amd64/mail.oci.tar" -C "$work/tree" code
refused 'an archive that is no image' 'is no OCI image layout'

# stage checks that the release may be made, asks the gate, and only then reads a key.
release=$(<tools/distribution/release.sh)
steps=$(sed -n '/^stage() {/,/^}/p' <<<"$release" | grep -oE '^ +(check_keys|load_keys)$|mail_engine_gate "[$]artifacts"' | awk '{print $1}' | paste -sd' ')
[[ "$steps" == 'check_keys mail_engine_gate load_keys' ]] ||
    { echo "stage must ask the hosting engine gate between check_keys and load_keys, and does: $steps" >&2; exit 1; }
checks=$(sed -n '/^check_keys() {/,/^}/p' <<<"$release")
[[ -n "$checks" ]]
if grep -E 'mounts|(^|[^a-z])(py|cat|cp|docker|openssl) ' <<<"$checks"; then echo 'check_keys reads a key.' >&2; exit 1; fi
echo 'PASS the release stops unless the pinned Mail clears its image, and builds no hosting engine'
