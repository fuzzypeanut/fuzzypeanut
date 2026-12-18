#!/usr/bin/env bash
# PRD 0048 D-1: desktop synchronization with a standard WebDAV client. rclone, run in its own container on the host
# network, synchronizes a synthetic tree into My files through the Gateway at https://fp-app.localhost:8443/dav/webdav/
# with the connected-device credential the browser "webdav" phase saved, then changes it locally and synchronizes
# again, and checks both directions byte for byte. The browser "webdav_revoke" phase checks the result in the Files API.
# Usage: webdav-sync.sh <state directory holding webdav.json>
#        webdav-sync.sh --check-obscure   (installer preflight: a password beginning with '-' round-trips; issue #116)
set -euo pipefail
rclone_image=rclone/rclone@sha256:3103526c506266a9ecdf064efe99bf3677d92ef6407af124d8c56b4f49cbaa51
obscure() {
    # The password goes on stdin, not argv, so a leading '-' is not parsed as a flag and it stays out of the process list.
    docker run --rm -i "$rclone_image" obscure -
}
if [[ ${1:-} == --check-obscure ]]; then
    password='-x-Yz9_Abc+/= q'
    revealed=$(docker run --rm "$rclone_image" reveal -- "$(printf '%s\n' "$password" | obscure)")
    [[ $revealed == "$password" ]] || { printf 'FAIL rclone obscure did not round-trip a password beginning with -\n' >&2; exit 1; }
    printf 'PASS rclone obscure round-trips a password beginning with -\n'
    exit 0
fi
state=${1:?state directory}
tree=$(mktemp -d)
chmod 0755 "$tree"
trap 'rm -rf "$tree"' EXIT
rclone() {
    # The development certificate authority differs between the Compose and Helm suites; TLS to the Gateway is
    # qualified elsewhere, so the client does not verify it here.
    docker run --rm --network host --add-host fp-app.localhost:127.0.0.1 --user "$(id -u):$(id -g)" -e HOME=/tmp \
        -e RCLONE_CONFIG=/dev/null -e RCLONE_WEBDAV_URL=https://fp-app.localhost:8443/dav/webdav/ \
        -e RCLONE_WEBDAV_VENDOR=other -e RCLONE_WEBDAV_USER="$user" -e RCLONE_WEBDAV_PASS="$secret" \
        -v "$tree:/data" "$rclone_image" --no-check-certificate --retries 1 --low-level-retries 1 "$@"
}
user=$(jq -r .username "$state/webdav.json")
folder=$(jq -r .folder "$state/webdav.json")
secret=$(jq -r .password "$state/webdav.json" | obscure)
remote=":webdav:$folder"

mkdir -p "$tree/up/Café notes/Inner folder" "$tree/down"
printf 'first version\n' >"$tree/up/edited.txt"
printf 'to be removed\n' >"$tree/up/removed.txt"
printf 'nested, with spaces and accents\n' >"$tree/up/Café notes/Inner folder/déjà vu.txt"
: >"$tree/up/empty.bin"
# Larger than three upload chunks (4,128,768 bytes each), so a streamed PUT spans several stored chunks.
head -c $((3 * 4128768 + 12345)) /dev/urandom >"$tree/up/large.bin"

rclone sync /data/up "$remote"
rclone check --download /data/up "$remote"
printf 'PASS rclone synchronized a nested tree with spaces, accents, an empty file and a 12 MiB file into My files over WebDAV through the Gateway, and every byte read back\n'

printf 'second, longer version\n' >"$tree/up/edited.txt"
rm "$tree/up/removed.txt"
printf 'added locally\n' >"$tree/up/added.txt"
rclone sync /data/up "$remote"
rclone check --download /data/up "$remote"
rclone sync "$remote" /data/down
diff -r "$tree/up" "$tree/down"
printf 'PASS after a local edit, deletion and addition, rclone synchronized the change up, and a fresh download of the folder matched the local tree exactly\n'
