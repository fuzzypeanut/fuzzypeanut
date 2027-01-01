#!/usr/bin/env bash
# The weekly re-signing of each channel's index needs only that channel's index key (PRD 0095 R-5, R-10, A-15): the real
# release.sh against a throwaway registry, with test-only keys. The publisher key is deleted before anything is
# re-signed. The source tree is small but signed like a published one; its applications are fixtures.
#
#   resign.sh REGISTRY_IMAGE    any build of the platform's Registry image, which signs and verifies the index
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
image=${1:?Usage: resign.sh REGISTRY_IMAGE}
repo=$PWD
python_image=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
oras_image=ghcr.io/oras-project/oras@sha256:c5ae490bc6a3a095a6400107134433414bce6bf7f95610eaff1b82d8c935d4d4
distribution=registry@sha256:478f5cb50b0be69cec368703677c25cfc92f69b47dc35ad0d79f797f461f00d2
work=$(mktemp -d)
chmod 0755 "$work"
server=fp-resign-$$
pushed=
trap 'docker rm -f "$server" >/dev/null 2>&1 || true
    [[ -z "$pushed" ]] || docker image rm "$pushed" >/dev/null 2>&1 || true
    rm -rf -- "$work"' EXIT
pass() { printf 'PASS %s\n' "$*"; }
py() { docker run -i --rm --network none --user "$(id -u):$(id -g)" -v "$repo:$repo:ro" -v "$work:$work" -w "$repo" "$python_image" "$@"; }
oras() { docker run --rm --network host --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$work:$work" -w "$PWD" "$oras_image" "$@"; }

docker run -d --name "$server" -p 127.0.0.1::5000 "$distribution" >/dev/null
destination=$(docker port "$server" 5000/tcp | head -1 | sed 's/^127\.0\.0\.1:/localhost:/')/fuzzypeanut
for _ in $(seq 1 30); do curl -fsS -o /dev/null "http://${destination%/*}/v2/" 2>/dev/null && break; sleep 1; done
pushed=$destination/registry:fixture
docker image inspect "$image" >/dev/null 2>&1 || docker pull -q "$image" >/dev/null
docker tag "$image" "$pushed"
docker push -q "$pushed" >/dev/null
registry_digest=$(oras manifest fetch --plain-http --descriptor "$pushed" | jq -er .digest)

for channel in development stable; do
    tag=stable version=1.0.0
    [[ $channel == stable ]] || { tag=dev; version=0.1.0-dev.7; }
    base=$work/$channel
    mkdir -p "$base/keys/publisher" "$base/keys/index" "$base/site/blobs/sha256"
    official=$base/official.json
    cp tools/installer/official-release.json "$official"
    if [[ $channel == stable ]]; then
        # Without the keys that development trusts besides its own: the stable key is one of them (PRD 0095 R-11).
        jq '.overlapPublishers = [] | .revokedPublishers = [] | .channel = "stable" | .notice = "stable release" | .source.name = "fuzzypeanut-stable" |
            .source.indexKeyId = "org.fuzzypeanut.stable-index-1" | .publisher.keyId = "org.fuzzypeanut.stable-release-1"' \
            tools/installer/official-release.json >"$official"
    fi
    for key in publisher index; do py openssl genpkey -algorithm ED25519 -out "$base/keys/$key/$key.key"; done
    py python -B tools/distribution/release-keys.py fill "$official" "$base/keys/publisher/publisher.key" "$base/keys/index/index.key"

    # The published tree: a signed suite that pins this Registry image, and a signed index of one application.
    printf 'manifest of %s\n' "$channel" >"$base/manifest"
    blob=$(sha256sum "$base/manifest" | cut -d' ' -f1)
    cp "$base/manifest" "$base/site/blobs/sha256/$blob"
    py python -B - "$channel" "$version" "$registry_digest" >"$base/site/suite.json" <<PYTHON
import json, sys
sys.path.insert(0, "$repo/tools/installer")
from plan import CORE, DEPENDENCIES
channel, version, registry = sys.argv[1:]
digest = "sha256:" + "a" * 64
images = {name: f"ghcr.io/fuzzypeanut/{name}@{digest}" for name in CORE | DEPENDENCIES.keys()}
images |= {"registry": f"ghcr.io/fuzzypeanut/registry@{registry}", "postgres": f"docker.io/library/postgres@{digest}"}
suite = {"schemaVersion": 1, "version": version, "channel": channel, "revision": "c" * 40,
         "installer": {"fuzzypeanut-installer.tar.gz": digest, "install.sh": digest},
         "platforms": {"amd64": {"images": images,
                                 "packages": {app: {"version": "1.0.0", "digest": digest} for app in DEPENDENCIES}}}}
if channel == "stable":
    suite["candidate"] = {"version": "0.1.0-dev.7", "digest": digest}
print(json.dumps(suite))
PYTHON
    py openssl pkeyutl -sign -rawin -inkey "$base/keys/publisher/publisher.key" -in "$base/site/suite.json" -out "$base/site/suite.sig"
    jq -n --slurpfile official "$official" --arg blob "sha256:$blob" --argjson size "$(stat -c %s "$base/manifest")" '
        ($official[0].source) as $source |
        {schemaVersion: "1.0.0", source: {name: $source.name, serial: 1000, generatedAt: "2026-01-01T00:00:00Z", expiresAt: "2026-01-31T00:00:00Z"},
         signingKey: {keyId: $source.indexKeyId, publicKey: ("A" * 43)}, hosts: $source.hosts,
         plugins: [{id: "org.fuzzypeanut.contacts", publisher: "org.fuzzypeanut", name: "Contacts", versions: [
            {version: "1.0.0", manifest: {digest: $blob, size: $size}, images: [], frontend: [], revoked: false}]}],
         integrity: {}}' >"$base/unsigned.json"
    docker run --rm --network none --user "$(id -u):$(id -g)" -v "$base:$base:ro" "$image" \
        sign-index "$base/unsigned.json" "$base/keys/index/index.key" >"$base/site/index.json"
    # As published by the platform's publish job; an index past its expiry is what a missed week leaves behind.
    (cd "$base" && oras push --plain-http --artifact-type application/vnd.fuzzypeanut.source.v1 "$destination/source:$tag" site >/dev/null)

    rm -rf "$base/keys/publisher"
    resign() { FP_PLAIN_HTTP=1 FP_RELEASE_KEYS=$1 bash tools/distribution/release.sh resign "$destination" "$2" "$official" "$3"; }
    serial=$(date +%s)
    resign "$base/keys" "$serial" "$base/resigned" >"$base/resign.log" 2>&1 || { cat "$base/resign.log" >&2; exit 1; }
    mkdir "$base/pulled"
    (cd "$base/pulled" && oras pull --plain-http "$destination/source:$tag" >/dev/null)
    fingerprint=$(jq -r .source.indexKeyFingerprint "$official")
    # Not expired, the new serial, and everything else as published, byte for byte.
    docker run --rm --network none --user "$(id -u):$(id -g)" -v "$base:$base:ro" "$image" verify-index "$base/pulled/site/index.json" "$fingerprint" |
        jq -e --argjson serial "$serial" '.serial == $serial and .expired == false' >/dev/null
    diff -r --exclude index.json "$base/site" "$base/pulled/site"
    same='del(.source.serial, .source.generatedAt, .source.expiresAt, .integrity)'
    cmp <(jq -S "$same" "$base/site/index.json") <(jq -S "$same" "$base/pulled/site/index.json")
    pass "$channel: source:$tag was re-signed with the index key alone; its serial and expiry moved, and suite.json, its signature and every blob did not"

    refused() { # EXPECTED KEYS SERIAL
        local status=0
        rm -rf "$base/refused"
        resign "$2" "$3" "$base/refused" >"$base/refused.log" 2>&1 || status=$?
        [[ $status != 0 ]] && grep -q "$1" "$base/refused.log" || { cat "$base/refused.log" >&2; exit 1; }
        [[ "$(oras manifest fetch --plain-http --descriptor "$destination/source:$tag" | jq -r .digest)" == "$current" ]]
    }
    current=$(oras manifest fetch --plain-http --descriptor "$destination/source:$tag" | jq -er .digest)
    refused 'The new serial must exceed the published one' "$base/keys" "$serial"
    # The weekly job names the suite.json that Pages serves. Another release has not passed release-smoke.
    jq '.revision = "d" * 40' "$base/site/suite.json" >"$base/served.json"
    FP_SERVED_SUITE=$base/served.json refused 'has not passed release-smoke' "$base/keys" "$((serial + 1))"
    mkdir -p "$base/other/index"
    py openssl genpkey -algorithm ED25519 -out "$base/other/index/index.key"
    refused 'does not match the fingerprint committed' "$base/other" "$((serial + 1))"
    pass "$channel: a serial that does not rise, a release that is not the served one and another index key are refused, and source:$tag stays as it is"
    FP_SERVED_SUITE=$base/site/suite.json resign "$base/keys" "$((serial + 1))" "$base/again" >"$base/again.log" 2>&1 || { cat "$base/again.log" >&2; exit 1; }
    pass "$channel: the served release is re-signed"
done
# The channels do not touch each other, and neither key directory can make a release.
[[ "$(jq -r .source.name "$work/development/pulled/site/index.json")" != "$(jq -r .source.name "$work/stable/pulled/site/index.json")" ]]
status=0
output=$(FP_RELEASE_KEYS=$work/development/keys bash tools/distribution/release.sh stage "$work" 1 "$work/development/official.json" "$work/stage" 2>&1) || status=$?
[[ $status == 1 && "$output" == *'FP_RELEASE_KEYS lacks a key'* ]] || { printf '%s\n' "$output" >&2; exit 1; }
pass 'the index key alone cannot stage a release'
status=0
output=$(PUBLISHER_KEY=x INDEX_KEY=y bash tools/distribution/write-keys.sh --index-only "$work/both" 2>&1) || status=$?
[[ $status == 1 && ! -e "$work/both" ]]
pass 'the re-signing job stops if it is given a publisher key'
