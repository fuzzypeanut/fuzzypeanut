#!/usr/bin/env bash
# What must still work once a stable release is published (PRD 0095 R-5, R-10, R-13): publish never moves a channel back,
# a bad release is marked revoked, and both stable keys can be rotated and revoked. The real release.sh against a
# throwaway registry, with test-only keys and small trees that are signed like published ones. promote.sh does the same
# rotation with real packages, up to the next stable release.
#
#   after-stable.sh REGISTRY_IMAGE    any build of the platform's Registry image, which signs and verifies the indexes
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
image=${1:?Usage: after-stable.sh REGISTRY_IMAGE}
repo=$PWD
python_image=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
distribution=registry@sha256:478f5cb50b0be69cec368703677c25cfc92f69b47dc35ad0d79f797f461f00d2
oras_image=$(sed -n 's/^oras_image=//p' tools/distribution/release.sh)
work=$(mktemp -d)
chmod 0755 "$work"
server=fp-after-stable-$$
pushed=
trap 'docker rm -f "$server" >/dev/null 2>&1 || true
    [[ -z "$pushed" ]] || docker image rm "$pushed" >/dev/null 2>&1 || true
    rm -rf -- "$work"' EXIT
pass() { printf 'PASS %s\n' "$*"; }
py() { docker run -i --rm --network none --user "$(id -u):$(id -g)" -v "$repo:$repo:ro" -v "$work:$work" -w "$repo" "$python_image" "$@"; }
oras() { docker run --rm --network host --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$work:$work" -w "$PWD" "$oras_image" "$@"; }
keytool() { py python -B tools/distribution/release-keys.py "$@"; }
registry() { docker run --rm --network none --user "$(id -u):$(id -g)" -v "$work:$work:ro" "$image" "$@"; }

docker run -d --name "$server" -p 127.0.0.1::5000 "$distribution" >/dev/null
host=$(docker port "$server" 5000/tcp | head -1 | sed 's/^127\.0\.0\.1:/localhost:/')
destination=$host/fuzzypeanut
export FP_PLAIN_HTTP=1 FP_STAGING=$host/staging
for _ in $(seq 1 30); do curl -fsS -o /dev/null "http://$host/v2/" 2>/dev/null && break; sleep 1; done
pushed=$destination/registry:fixture
docker image inspect "$image" >/dev/null 2>&1 || docker pull -q "$image" >/dev/null
docker tag "$image" "$pushed"
docker push -q "$pushed" >/dev/null
registry_digest=$(oras manifest fetch --plain-http --descriptor "$pushed" | jq -er .digest)

# Keys: development, and the stable ones before (1) and after (2) the rotation.
for name in development-publisher development-index publisher-1 index-1 publisher-2 index-2; do
    mkdir -p "$work/keys"
    py openssl genpkey -algorithm ED25519 -out "$work/keys/$name.key"
done
index_only() { install -d -m 700 "$work/$1" "$work/$1/index"; cp "$work/keys/$1.key" "$work/$1/index/index.key"; }
index_only index-1
index_only index-2
cp tools/installer/official-release.json "$work/development.json"
cp tools/installer/official-release-stable.json "$work/stable-1.json"
keytool fill "$work/development.json" "$work/keys/development-publisher.key" "$work/keys/development-index.key"
keytool fill "$work/stable-1.json" "$work/keys/publisher-1.key" "$work/keys/index-1.key"

# release OUT OFFICIAL PUBLISHER INDEX SUITE_VERSION APP_VERSION SERIAL: a staged release, as stage or promote leaves it.
# Mail always has version 1.0.0, like an application that did not change.
release() {
    local out=$work/$1 official=$work/$2 publisher=$work/keys/$3.key index=$work/keys/$4.key version=$5 app=$6 serial=$7
    local site=$work/$1/site channel tag file
    channel=$(jq -r .channel "$official")
    mkdir -p "$site/blobs/sha256" "$out/tools/installer"
    cp "$official" "$out/tools/installer/official-release.json"
    tar -czf "$site/fuzzypeanut-installer.tar.gz" -C "$out" tools
    echo "install.sh of $version" >"$site/install.sh"
    py python -B - "$channel" "$version" "$app" "$serial" "$registry_digest" "$official" "$out" <<PYTHON
import hashlib, json, pathlib, sys
from datetime import datetime, timedelta, timezone
sys.path.insert(0, "$repo/tools/installer")
from plan import CORE, DEPENDENCIES
channel, version, app_version, serial, registry, official, out = sys.argv[1:]
out, source = pathlib.Path(out), json.loads(pathlib.Path(official).read_text())["source"]
def sha(data): return hashlib.sha256(data).hexdigest()
digest = "sha256:" + "a" * 64
versions = {app: "1.0.0" if app == "mail" else app_version for app in DEPENDENCIES}
plugins = []
for app in sorted(DEPENDENCIES):
    data = f"{app} {versions[app]}\n".encode()
    (out / "site/blobs/sha256" / sha(data)).write_bytes(data)
    plugins.append({"id": f"org.fuzzypeanut.{app}", "publisher": "org.fuzzypeanut", "name": app.title(), "versions": [
        {"version": versions[app], "manifest": {"digest": "sha256:" + sha(data), "size": len(data)}, "images": [],
         "frontend": [], "revoked": False}]})
images = {name: f"ghcr.io/fuzzypeanut/{name}@{digest}" for name in CORE | DEPENDENCIES.keys()}
images |= {"registry": f"ghcr.io/fuzzypeanut/registry@{registry}", "postgres": f"docker.io/library/postgres@{digest}",
           "object-storage": f"docker.io/versity/versitygw@{digest}"}
suite = {"schemaVersion": 1, "version": version, "channel": channel, "revision": "c" * 40,
         "installer": {name: "sha256:" + sha((out / "site" / name).read_bytes()) for name in ("fuzzypeanut-installer.tar.gz", "install.sh")},
         "platforms": {"amd64": {"images": images, "packages": {app: {"version": versions[app], "digest": digest} for app in DEPENDENCIES}}}}
if channel == "stable":
    suite["candidate"] = {"version": "0.1.0-dev.7", "digest": digest}
(out / "site/suite.json").write_text(json.dumps(suite))
now, stamp = datetime.now(timezone.utc), "%Y-%m-%dT%H:%M:%SZ"
(out / "unsigned.json").write_text(json.dumps({"schemaVersion": "1.0.0", "source": {"name": source["name"], "serial": int(serial),
    "generatedAt": now.strftime(stamp), "expiresAt": (now + timedelta(days=30)).strftime(stamp)},
    "signingKey": {"keyId": source["indexKeyId"], "publicKey": "A" * 43}, "hosts": source["hosts"], "plugins": plugins, "integrity": {}}))
PYTHON
    for file in suite.json fuzzypeanut-installer.tar.gz install.sh; do
        py openssl pkeyutl -sign -rawin -inkey "$publisher" -in "$site/$file" -out "$site/$file.sig"
    done
    mv "$site/suite.json.sig" "$site/suite.sig"
    registry sign-index "$out/unsigned.json" "$index" >"$site/index.json"
    tag=$version
    [[ "$channel" == stable ]] || tag=dev.${version##*-dev.}
    (cd "$out" && oras push --plain-http --artifact-type application/vnd.fuzzypeanut.source.v1 "$FP_STAGING/source:$tag" site >/dev/null)
    echo "source $tag $(oras manifest fetch --plain-http --descriptor "$FP_STAGING/source:$tag" | jq -er .digest)" >"$out/images.txt"
}
tagged() { oras manifest fetch --plain-http --descriptor "$destination/source:$1" 2>/dev/null | jq -r .digest; }
run() { bash tools/distribution/release.sh "$@" >"$work/log" 2>&1; }
accepted() { local what=$1; shift; run "$@" || { cat "$work/log" >&2; echo "FAIL $what" >&2; exit 1; }; }
# put SITE NAME: whoever can write to the registry moves source:NAME to the tree SITE, past release.sh.
put() {
    rm -rf "$work/put"
    mkdir "$work/put"
    cp -r "$1" "$work/put/site"
    (cd "$work/put" && oras push --plain-http --artifact-type application/vnd.fuzzypeanut.source.v1 "$destination/source:$2" site >/dev/null)
}
refused() { # MESSAGE WHAT COMMAND...
    local message=$1 what=$2 status=0 before
    shift 2
    before="$(tagged stable) $(tagged dev)"
    run "$@" || status=$?
    [[ $status != 0 ]] && grep -qF -- "$message" "$work/log" || { cat "$work/log" >&2; echo "FAIL $what: expected '$message'" >&2; exit 1; }
    [[ "$(tagged stable) $(tagged dev)" == "$before" ]] || { echo "FAIL $what moved a tag" >&2; exit 1; }
}
n=0
pages() { n=$((n + 1)); accepted "$1" pages "$destination" "$work/development.json" "$work/$2" "$work/site$n"; }
# Whether the Registry accepts VERSION of APP in INDEX, signed with the key of the description.
select_version() { registry verify-index "$1" "$(keytool fingerprint "$work/$2")" --select "org.fuzzypeanut.$3" "$4" 2>&1; }

# 1. publish only moves a channel forward.
release dev-8 development.json development-publisher development-index 0.1.0-dev.8 1.0.0-dev.8 8
release dev-9 development.json development-publisher development-index 0.1.0-dev.9 1.0.0-dev.9 9
release one stable-1.json publisher-1 index-1 1.0.0 1.0.0 1000
release two stable-1.json publisher-1 index-1 1.0.1 1.0.1 1001
release late stable-1.json publisher-1 index-1 1.0.2 1.0.2 999
accepted 'the first release' publish "$work/dev-8" "$destination"
accepted 'the next release' publish "$work/dev-9" "$destination"
refused 'is older than the published 0.1.0-dev.9' 'an older development release' publish "$work/dev-8" "$destination"
FP_STABLE_SERIAL=1000 refused 'but the site serves a stable release' 'a stable release that disappeared from the registry' \
    last-stable "$destination" "$work/stable-1.json" "$work/disappeared"
accepted 'the first stable release' publish "$work/one" "$destination"
accepted 'the same release again' publish "$work/one" "$destination"
FP_RELEASE_KEYS=$work/index-1 accepted 'a re-signing' resign "$destination" 1100 "$work/stable-1.json" "$work/resigned"
resigned=$(tagged stable)
refused 'The index serial 1000 is not above the published 1100' 'the release before its re-signing' publish "$work/one" "$destination"
refused 'The index serial 1001 is not above the published 1100' 'a release signed before the re-signing' publish "$work/two" "$destination"
[[ -z "$(tagged 1.0.1)" ]] || { echo 'FAIL the refused release was pushed' >&2; exit 1; }
[[ "$(tagged stable)" == "$resigned" ]]
rm -r "$work/two"
release two stable-1.json publisher-1 index-1 1.0.1 1.0.1 1101
accepted 'a higher version and serial' publish "$work/two" "$destination"
refused 'is older than the published 1.0.1' 'an older stable release' publish "$work/one" "$destination"
refused 'The index serial 999 is not above' 'a higher version with an older index' publish "$work/late" "$destination"
pass 'publish moves dev and stable forward only: an older version or index serial is refused before any push, and the same release can be published again'

# 2. A bad release is marked revoked, with the index key alone.
export FP_RELEASE_KEYS=$work/index-1
FP_RELEASE_KEYS=$work/index-2 refused 'does not match the fingerprint committed' 'a revocation with another key' \
    revoke "$destination" 1200 "$work/stable-1.json" "$work/other-key" 1.0.0 'Loses data'
accepted 'revoking an earlier release' revoke "$destination" 1200 "$work/stable-1.json" "$work/revoke-1" 1.0.0 'Loses data'
grep -q 'kept org.fuzzypeanut.mail 1.0.0, which 1.0.1 still uses' "$work/log"
index=$work/revoke-1/site/index.json
[[ "$(select_version "$index" stable-1.json contacts 1.0.0 || true)" == *VERSION_REVOKED* ]]
select_version "$index" stable-1.json contacts 1.0.1 >/dev/null
select_version "$index" stable-1.json mail 1.0.0 >/dev/null
jq -e '[.plugins[].versions[] | select(.revoked) | .revokedReason] | length == 6 and all(. == "Loses data")' "$index" >/dev/null
refused 'Nothing of 1.0.0 is left to revoke' 'the same revocation again' revoke "$destination" 1201 "$work/stable-1.json" "$work/again" 1.0.0 'Loses data'
refused 'source:7.0.0 cannot be read' 'an unknown release' revoke "$destination" 1201 "$work/stable-1.json" "$work/unknown" 7.0.0 'Unknown'
refused 'at most 256 characters' 'a reason of two lines' revoke "$destination" 1201 "$work/stable-1.json" "$work/lines" 1.0.1 $'a\nb'
accepted 'revoking the current release' revoke "$destination" 1202 "$work/stable-1.json" "$work/revoke-2" 1.0.1 'Does not start'
index=$work/revoke-2/site/index.json
for app in contacts mail; do
    [[ "$(select_version "$index" stable-1.json "$app" "$(jq -r --arg app "$app" '.platforms.amd64.packages[$app].version' "$work/two/site/suite.json")" || true)" == *VERSION_REVOKED* ]]
done
cmp "$work/two/site/suite.json" "$work/revoke-2/site/suite.json"
pages 'a site whose stable release is revoked' stable-1.json
diff -r "$work/revoke-2/site" "$work/site$n/pages/stable"
accepted 'the weekly signing' resign "$destination" 1203 "$work/stable-1.json" "$work/weekly"
[[ "$(jq '[.plugins[].versions[] | select(.revoked)] | length' "$work/weekly/site/index.json")" == 13 ]]
# A revocation is final: neither the withdrawn release nor one that lists its versions comes back.
keytool trust "$work/stable-1.json" >"$work/trust.json"
if py python -B tools/distribution/release-image.py revoked "$work/two/unsigned.json" "$work/weekly/site" "$work/trust.json" >/dev/null 2>"$work/log"; then
    echo 'FAIL a release that lists revoked versions was accepted' >&2; exit 1
fi
grep -q 'was revoked (Does not start). A new release needs a higher version' "$work/log" || { cat "$work/log" >&2; exit 1; }
put "$work/two/site" stable
export FP_STABLE_SERIAL=1203
refused 'older than 1203, which the site serves' 'a site with a stable index moved back' \
    pages "$destination" "$work/development.json" "$work/stable-1.json" "$work/moved-pages"
refused 'older than 1203, which the site serves' 'the version check against a stable index moved back' \
    last-stable "$destination" "$work/stable-1.json" "$work/moved-last"
refused 'older than 1203, which the site serves' 'signing a stable index that was moved back' \
    resign "$destination" 1204 "$work/stable-1.json" "$work/moved-resign"
put "$work/weekly/site" stable
accepted 'the stable index that the site serves' last-stable "$destination" "$work/stable-1.json" "$work/moved-good"
unset FP_STABLE_SERIAL
if bash tools/distribution/release.sh last-stable ghcr.io/fuzzypeanut "$work/stable-1.json" "$work/forgotten" 2>"$work/log" ||
    ! grep -q 'Set FP_STABLE_SERIAL' "$work/log"; then cat "$work/log" >&2; echo 'FAIL the comparison can be forgotten' >&2; exit 1; fi
pass 'a revocation is final: a release that lists a revoked version is refused, and so is a stable index older than the served one, on every command that reads it'
pass 'revoke marks the packages of an earlier or of the current stable release: the Registry refuses them with VERSION_REVOKED, a package still in use is kept, and later signings keep the mark'

# 3. Both stable keys are replaced, and the old publisher key is revoked.
cp "$work/stable-1.json" "$work/stable-2.json"
keytool add-publisher "$work/stable-2.json" "$work/keys/publisher-2.key" org.fuzzypeanut.stable-release-2
keytool sign-with "$work/stable-2.json" org.fuzzypeanut.stable-release-2
keytool revoke-publisher "$work/stable-2.json" org.fuzzypeanut.stable-release-1
keytool index-key "$work/stable-2.json" "$work/keys/index-2.key" org.fuzzypeanut.stable-index-2
cp "$work/stable-2.json" "$work/unnamed.json"
refused 'name the last release in the release description' 'the site after a key change that names no release' \
    pages "$destination" "$work/development.json" "$work/unnamed.json" "$work/unnamed"
refused 'name the last release in the release description' 'the version check after a key change that names no release' \
    last-stable "$destination" "$work/unnamed.json" "$work/unnamed-last"
# Another release of the old keys is not the named one.
keytool previous "$work/unnamed.json" "$work/one/site/suite.json" "$work/one/site/index.json"
refused 'is not a signed stable suite' 'a release that is not the named one' \
    pages "$destination" "$work/development.json" "$work/unnamed.json" "$work/other"
if keytool previous "$work/stable-2.json" "$work/dev-9/site/suite.json" "$work/dev-9/site/index.json" 2>/dev/null; then echo 'FAIL a development suite was named' >&2; exit 1; fi
# The index from before the last weekly signing: the entry has to be renewed.
keytool previous "$work/stable-2.json" "$work/two/site/suite.json" "$work/revoke-2/site/index.json"
refused 'name the release once more' 'a release that was signed again since it was named' \
    pages "$destination" "$work/development.json" "$work/stable-2.json" "$work/renew"
keytool previous "$work/stable-2.json" "$work/two/site/suite.json" "$work/weekly/site/index.json"
pages 'the site between the key change and the next release' stable-2.json
diff -r "$work/weekly/site" "$work/site$n/pages/stable"
diff -r "$work/dev-9/site" "$work/site$n/pages/dev"
accepted 'the version check between the key change and the next release' last-stable "$destination" "$work/stable-2.json" "$work/last"
cmp "$work/two/site/suite.json" "$work/last/suite.json"
FP_RELEASE_KEYS=$work/index-2 refused 'was made before the keys changed' 'signing the old release with the new key' \
    resign "$destination" 1300 "$work/stable-2.json" "$work/mixed"
# The name lends the old release no trust beyond its own bytes. The index here is signed with the stolen old key and has a
# higher serial, but revokes nothing.
cp -r "$work/weekly/site" "$work/good"
jq '.source.serial = 5000' "$work/two/unsigned.json" >"$work/forged.json"
registry sign-index "$work/forged.json" "$work/keys/index-1.key" >"$work/forged-index.json"
registry verify-index "$work/forged-index.json" "$(keytool fingerprint "$work/stable-1.json")" >/dev/null
for case in index.json:'another index.json than the release description names' fuzzypeanut-installer.tar.gz:'does not name this' install.sh:'does not name this'; do
    rm -rf "$work/changed"
    mkdir "$work/changed"
    cp -r "$work/good" "$work/changed/site"
    if [[ "${case%%:*}" == index.json ]]; then
        cp "$work/forged-index.json" "$work/changed/site/index.json"
    else
        printf x >>"$work/changed/site/${case%%:*}"
    fi
    put "$work/changed/site" stable
    refused "${case#*:}" "a changed ${case%%:*} of the named release" \
        pages "$destination" "$work/development.json" "$work/stable-2.json" "$work/changed-${case%%:*}"
    refused "${case#*:}" "a changed ${case%%:*} of the named release, read before a promotion" \
        last-stable "$destination" "$work/stable-2.json" "$work/last-${case%%:*}"
done
put "$work/good" stable
release three stable-2.json publisher-2 index-2 1.0.2 1.0.2 1300
accepted 'the first release with the new keys' publish "$work/three" "$destination"
pages 'the site with the new keys' stable-2.json
diff -r "$work/three/site" "$work/site$n/pages/stable"
FP_RELEASE_KEYS=$work/index-2 accepted 'the weekly signing with the new key' resign "$destination" 1400 "$work/stable-2.json" "$work/weekly-2"
pass 'after both stable keys changed, exactly the release that the description names is still read, unchanged, with its own keys; without the name every command stops; then the next release and the weekly signing use the new keys'

# 4. After a rotation without a compromise the old publisher key stays trusted, and a release made with it can be revoked.
cp "$work/stable-2.json" "$work/stable-3.json"
py openssl genpkey -algorithm ED25519 -out "$work/keys/publisher-3.key"
keytool add-publisher "$work/stable-3.json" "$work/keys/publisher-3.key" org.fuzzypeanut.stable-release-3
keytool sign-with "$work/stable-3.json" org.fuzzypeanut.stable-release-3
release four stable-3.json publisher-3 index-2 1.0.3 1.0.3 1500
accepted 'the first release with the third key' publish "$work/four" "$destination"
export FP_RELEASE_KEYS=$work/index-2
accepted 'revoking a release of a key that is still trusted' revoke "$destination" 1501 "$work/stable-3.json" "$work/revoke-3" 1.0.2 'Loses data'
[[ "$(select_version "$work/revoke-3/site/index.json" stable-3.json contacts 1.0.2 || true)" == *VERSION_REVOKED* ]]
select_version "$work/revoke-3/site/index.json" stable-3.json contacts 1.0.3 >/dev/null
refused 'is not signed with a publisher key that is still trusted' 'revoking a release of a withdrawn key' \
    revoke "$destination" 1502 "$work/stable-3.json" "$work/withdrawn" 1.0.0 'Loses data'
pass 'after a rotation a release made with the earlier key, which is still trusted, can be revoked; one of a withdrawn key cannot, and the message says why'
