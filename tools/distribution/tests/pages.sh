#!/usr/bin/env bash
# The Pages site holds the published trees of both channels, each verified (PRD 0095 R-6), and last-stable reads the
# stable suite that the next development release must exceed (R-3): the real release.sh against a
# throwaway registry, with test-only keys. The trees are small but signed like published ones; their applications are
# fixtures.
#
#   pages.sh REGISTRY_IMAGE    any build of the platform's Registry image, which signs and verifies the indexes
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
image=${1:?Usage: pages.sh REGISTRY_IMAGE}
repo=$PWD
python_image=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
oras_image=ghcr.io/oras-project/oras@sha256:5fabb4e523de1781443c227fca62782a51aeacd044413c07f54dc64935d7f013
distribution=registry@sha256:478f5cb50b0be69cec368703677c25cfc92f69b47dc35ad0d79f797f461f00d2
work=$(mktemp -d)
chmod 0755 "$work"
server=fp-pages-test-$$
pushed=
trap 'docker rm -f "$server" "$server-denying" >/dev/null 2>&1 || true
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

sign() { py openssl pkeyutl -sign -rawin -inkey "$base/publisher.key" -in "$1" -out "$2"; }
# publish CHANNEL: pushes $work/CHANNEL/site as that channel's source.
publish() {
    local tag=stable
    [[ $1 == stable ]] || tag=dev
    (cd "$work/$1" && oras push --plain-http --artifact-type application/vnd.fuzzypeanut.source.v1 "$destination/source:$tag" site >/dev/null)
}
# index CHANNEL EXPIRES: signs $work/CHANNEL/site/index.json.
index() {
    local base=$work/$1
    jq -n --slurpfile official "$base/official.json" --arg expires "$2" --arg blob "sha256:$(cat "$base/blob")" \
        --argjson size "$(stat -c %s "$base/manifest")" '
        ($official[0].source) as $source |
        {schemaVersion: "1.0.0", source: {name: $source.name, serial: 1000, generatedAt: "2026-01-01T00:00:00Z", expiresAt: $expires},
         signingKey: {keyId: $source.indexKeyId, publicKey: ("A" * 43)}, hosts: $source.hosts,
         plugins: [{id: "org.fuzzypeanut.contacts", publisher: "org.fuzzypeanut", name: "Contacts", versions: [
            {version: "1.0.0", manifest: {digest: $blob, size: $size}, images: [], frontend: [], revoked: false}]}],
         integrity: {}}' >"$base/unsigned.json"
    docker run --rm --network none --user "$(id -u):$(id -g)" -v "$base:$base:ro" "$image" \
        sign-index "$base/unsigned.json" "$base/index.key" >"$base/site/index.json"
}
for channel in development stable; do
    base=$work/$channel
    mkdir -p "$base/site/blobs/sha256"
    description=tools/installer/official-release.json
    [[ $channel == development ]] || description=tools/installer/official-release-stable.json
    cp "$description" "$base/official.json"
    for key in publisher index; do py openssl genpkey -algorithm ED25519 -out "$base/$key.key"; done
    py python -B tools/distribution/release-keys.py fill "$base/official.json" "$base/publisher.key" "$base/index.key"
    printf 'manifest of %s\n' "$channel" >"$base/manifest"
    sha256sum "$base/manifest" | cut -d' ' -f1 >"$base/blob"
    cp "$base/manifest" "$base/site/blobs/sha256/$(cat "$base/blob")"
    for file in fuzzypeanut-installer.tar.gz install.sh; do
        printf '%s of %s\n' "$file" "$channel" >"$base/site/$file"
        sign "$base/site/$file" "$base/site/$file.sig"
    done
    py python -B - "$channel" "$registry_digest" "$base/site" >"$base/suite.json" <<PYTHON
import hashlib, json, pathlib, sys
sys.path.insert(0, "$repo/tools/installer")
from plan import CORE, DEPENDENCIES
channel, registry, site = sys.argv[1:]
digest = "sha256:" + "a" * 64
images = {name: f"ghcr.io/fuzzypeanut/{name}@{digest}" for name in CORE | DEPENDENCIES.keys()}
images |= {"registry": f"ghcr.io/fuzzypeanut/registry@{registry}", "postgres": f"docker.io/library/postgres@{digest}",
           "object-storage": f"docker.io/versity/versitygw@{digest}"}
suite = {"schemaVersion": 1, "version": "1.0.0" if channel == "stable" else "0.1.0-dev.7", "channel": channel, "revision": "c" * 40,
         "installer": {name: "sha256:" + hashlib.sha256((pathlib.Path(site) / name).read_bytes()).hexdigest()
                       for name in ("fuzzypeanut-installer.tar.gz", "install.sh")},
         "platforms": {"amd64": {"images": images,
                                 "packages": {app: {"version": "1.0.0", "digest": digest} for app in DEPENDENCIES}}}}
if channel == "stable":
    suite["candidate"] = {"version": "0.1.0-dev.7", "digest": digest}
print(json.dumps(suite))
PYTHON
    cp "$base/suite.json" "$base/site/suite.json"
    sign "$base/site/suite.json" "$base/site/suite.sig"
    index "$channel" "$(date -u -d '+20 days' +%Y-%m-%dT%H:%M:%SZ)"
done

n=0
# Assembles the site in $work/out$n; its output in $work/log.
pages() {
    n=$((n + 1))
    FP_PLAIN_HTTP=1 bash tools/distribution/release.sh pages "$destination" "$work/development/official.json" \
        "$work/stable/official.json" "$work/out$n" >"$work/log" 2>&1
}
expect() { pages || { cat "$work/log" >&2; echo "FAIL $1" >&2; exit 1; }; }
refused() { # MESSAGE WHAT
    local status=0
    pages || status=$?
    [[ $status != 0 ]] && grep -qF -- "$1" "$work/log" || { cat "$work/log" >&2; echo "FAIL $2: expected a refusal with '$1'" >&2; exit 1; }
}

# last_stable: the last stable suite in $work/last$n, for the version check of the next development release (R-2, R-3).
last_stable() {
    n=$((n + 1))
    FP_PLAIN_HTTP=1 bash tools/distribution/release.sh last-stable "$destination" "$work/stable/official.json" "$work/last$n" >"$work/log" 2>&1
}
# No suite is written before the first stable release, before and after the first development one.
no_stable() {
    last_stable || { cat "$work/log" >&2; echo 'FAIL last-stable without a stable release' >&2; exit 1; }
    grep -q 'There is no stable release' "$work/log"
    [[ ! -e "$work/last$n/suite.json" ]]
}

refused 'has no development release' 'nothing published'
no_stable
publish development
no_stable
expect 'development alone'
diff -r "$work/development/site" "$work/out$n/pages/dev"
[[ "$(ls "$work/out$n/pages")" == dev ]]
pass 'before the first stable release the site holds /dev/ alone'
publish stable
expect 'both channels'
diff -r "$work/development/site" "$work/out$n/pages/dev"
diff -r "$work/stable/site" "$work/out$n/pages/stable"
[[ "$(ls "$work/out$n/pages" | paste -sd' ')" == 'dev stable' ]]
pass 'after it, every deployment holds /dev/ and /stable/, byte for byte as published'

last_stable || { cat "$work/log" >&2; exit 1; }
cmp "$work/stable/site/suite.json" "$work/last$n/suite.json"
pass 'last-stable finds no suite before the first stable release, and its verified suite.json after it'

# A stable deployment keeps the development release that the site serves, although a newer one is published.
(cd "$work/development" && oras push --plain-http --artifact-type application/vnd.fuzzypeanut.source.v1 "$destination/source:dev.1000" site >/dev/null)
cp -r "$work/development/site" "$work/served"
index development "$(date -u -d '+21 days' +%Y-%m-%dT%H:%M:%SZ)"
publish development
FP_DEV_TAG=dev.1000 expect 'the served development release'
diff -r "$work/served" "$work/out$n/pages/dev"
expect 'the newest development release'
diff -r "$work/development/site" "$work/out$n/pages/dev"
if diff -rq "$work/served" "$work/out$n/pages/dev" >/dev/null; then echo 'FAIL the two development trees are equal' >&2; exit 1; fi
pass 'a stable deployment can keep the served development release'

# GHCR answers DENIED for a package that does not exist and for one that it hides. That is no first publication.
denying=$server-denying
docker run -d --name "$denying" -p 127.0.0.1::8000 "$python_image" python -c '
import http.server
class Denied(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = b"{\"errors\":[{\"code\":\"DENIED\",\"message\":\"requested access to the resource is denied\"}]}"
        # As GHCR: the token for the repository is refused.
        token = self.path.startswith("/token")
        self.send_response(403 if token else 401)
        if not token:
            self.send_header("WWW-Authenticate", "Bearer realm=\"http://%s/token\",service=\"test\"" % self.headers["Host"])
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.command == "GET":
            self.wfile.write(body)
    do_HEAD = do_GET
http.server.HTTPServer(("", 8000), Denied).serve_forever()' >/dev/null
denied=$(docker port "$denying" 8000/tcp | head -1 | sed 's/^127\.0\.0\.1:/localhost:/')/fuzzypeanut
for _ in $(seq 1 30); do [[ "$(curl -s -o /dev/null -w '%{http_code}' "http://${denied%/*}/v2/")" == 401 ]] && break; sleep 1; done
published=$destination destination=$denied status=0
last_stable || status=$?
[[ $status != 0 ]] && grep -q 'Only if nothing was ever published there' "$work/log" && [[ ! -e "$work/last$n/suite.json" ]] ||
    { cat "$work/log" >&2; echo 'FAIL denied answers were taken for a first publication' >&2; exit 1; }
FP_FIRST_PUBLICATION=1 last_stable || { cat "$work/log" >&2; echo 'FAIL the first publication was refused' >&2; exit 1; }
[[ ! -e "$work/last$n/suite.json" ]]
destination=$published
pass 'a registry that denies both trees stops last-stable, unless the run says that it is the first publication'

# Each case changes the published stable tree, which must stop the deployment, and puts it back.
cp -r "$work/stable/site" "$work/good"
restore() { rm -rf "$work/stable/site"; cp -r "$work/good" "$work/stable/site"; }
base=$work/stable
cp "$work/development/site/suite.json" "$work/development/site/suite.sig" "$base/site/"
publish stable
refused 'suite.json is not a signed stable suite' 'the development suite as stable'
status=0
last_stable || status=$?
[[ $status != 0 && ! -e "$work/last$n/suite.json" ]] && grep -qF 'suite.json is not a signed stable suite' "$work/log"
restore
printf 'x' >>"$base/site/install.sh"
publish stable
refused 'suite.json does not name this install.sh' 'a changed install.sh'
restore
cp "$work/development/site/index.json" "$base/site/index.json"
publish stable
refused 'the index does not verify with the committed index key' 'the development index as stable'
restore
jq '.source.name = "fuzzypeanut-development-not-for-production"' "$base/unsigned.json" >"$base/renamed.json"
docker run --rm --network none --user "$(id -u):$(id -g)" -v "$base:$base:ro" "$image" sign-index "$base/renamed.json" "$base/index.key" >"$base/site/index.json"
publish stable
refused 'holds the index of another source' 'an index with another source name'
restore
printf 'x' >>"$base/site/blobs/sha256/$(cat "$base/blob")"
publish stable
refused 'has another digest' 'a changed blob'
restore
rm "$base/site/blobs/sha256/$(cat "$base/blob")"
: >"$base/empty"; cp "$base/empty" "$base/site/blobs/sha256/$(sha256sum "$base/empty" | cut -d' ' -f1)"
publish stable
refused 'lacks the listed blob' 'a missing blob'
restore
pass 'a stable tree that does not verify with the stable description stops the deployment'

index stable 2026-01-31T00:00:00Z
publish stable
expect 'an expired stable index'
grep -q 'the stable index has expired' "$work/log"
diff -r "$base/site" "$work/out$n/pages/stable"
pass 'an expired index is deployed with a warning, so that it cannot keep the other channel from being deployed'
