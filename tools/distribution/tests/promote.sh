#!/usr/bin/env bash
# The promotion of a published development release to a stable one (PRD 0095 R-7 to R-9, A-5 and part of A-6): the real
# release.sh with test-only stable keys, against the throwaway registries of the release dry-run.
#
#   promote.sh DESTINATION CANDIDATE DEVELOPMENT WORK
#       DESTINATION holds the published development release CANDIDATE, signed as DEVELOPMENT describes. WORK is a new
#       directory; it keeps the stable release description, the keys and the promoted release for later steps.
# Environment: FP_STAGING and FP_PLAIN_HTTP as for release.sh; both registries are on localhost. FP_STABLE_KEYS, optional: a directory
# with the test-only stable keys, publisher/publisher.key and index/index.key; otherwise they are generated.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
[[ $# == 4 ]] || { sed -n '5,8p' "$0" >&2; exit 2; }
destination=$1 candidate=$2 development=$(realpath "$3")
mkdir -p "$4"
work=$(realpath "$4") repo=$PWD
python_image=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
staging=${FP_STAGING:-localhost:5000/fuzzypeanut}
[[ "$destination" == localhost:* && "$staging" == localhost:* ]] || { echo 'This test writes only to registries on localhost.' >&2; exit 2; }
export FP_RELEASE_ARCHITECTURES=amd64
pass() { printf 'PASS %s\n' "$*"; }
# shellcheck source=tools/distribution/tests/office-output.sh
source tools/distribution/tests/office-output.sh
py() { docker run -i --rm --network none --user "$(id -u):$(id -g)" -v "$repo:$repo:ro" -v "$work:$work" -w "$repo" "$python_image" "$@"; }
digest() { curl -fsSI -H 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json' \
    "http://${destination%/*}/v2/${destination##*/}/$1/manifests/$2" | tr -d '\r' | awk 'tolower($1) == "docker-content-digest:" { print $2 }'; }

install -d -m 700 "$work/keys" "$work/keys/publisher" "$work/keys/index"
for key in publisher index; do
    if [[ -n "${FP_STABLE_KEYS:-}" ]]; then
        cp "$FP_STABLE_KEYS/$key/$key.key" "$work/keys/$key/"
    else
        py openssl genpkey -algorithm ED25519 -out "$work/keys/$key/$key.key"
    fi
done
cp tools/installer/official-release-stable.json "$work/official.json"
py python -B tools/distribution/release-keys.py fill "$work/official.json" "$work/keys/publisher/publisher.key" "$work/keys/index/index.key"
FP_PLAIN_HTTP=1 bash tools/distribution/release.sh pages "$destination" "$development" "$work/official.json" "$work/before" >/dev/null

# The candidate's own tree and the digest of its suite.json, as the release record names them.
(cd "$work" && docker run --rm --network host --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$work:$work" -w "$work" \
    "$(sed -n 's/^oras_image=//p' "$repo/tools/distribution/release.sh")" pull --plain-http -o "$work/candidate" \
    "$destination/source:dev.${candidate##*-dev.}" >/dev/null)
tree=$work/candidate/site
suite_digest=sha256:$(sha256sum "$tree/suite.json" | cut -d' ' -f1)

n=0
mkdir "$work/records"
promote() { # DIGEST VERSION [JQ-FILTER for the gate record], with FP_RELEASE_KEYS
    n=$((n + 1))
    # A test record. The real ones are docs/releases/X.Y.Z.json, and only the owner enters G-9 there.
    jq -n --arg candidate "$candidate" --arg digest "$1" --arg version "$2" '
        {outcome: "passed", candidate: $digest, evidence: ["https://example.org/dry-run"]} as $passed |
        {schemaVersion: 1, version: $version, candidate: {version: $candidate, digest: $digest},
         gates: ([range(1; 9) | {key: "G-\(.)", value: $passed}] | from_entries |
             .["G-9"] = $passed + {outcome: "approved", by: "dry-run", date: "2026-01-01"})}' |
        jq "${3:-.}" >"$work/records/$2.json"
    office_outputs "$work/records" "$2" "$candidate" "$1"
    [[ -z "${office:-}" ]] || sed -i "$office" "$work/records/$2-office-helm.txt"
    FP_PLAIN_HTTP=1 bash tools/distribution/release.sh promote "$destination" "$work/records/$2.json" "$development" \
        "${description:-$work/official.json}" "$work/out$n" >"$work/log" 2>&1
}
# The keys do not exist here, so a refusal with MESSAGE came before a key was read.
refused() { # MESSAGE WHAT DIGEST VERSION [JQ-FILTER]
    local status=0
    FP_RELEASE_KEYS=$work/no-keys promote "$3" "$4" "${5:-.}" || status=$?
    [[ $status != 0 ]] && grep -qF -- "$1" "$work/log" || { tail -40 "$work/log" >&2; echo "FAIL $2: expected '$1'" >&2; exit 1; }
    [[ -z "$(digest source stable 2>/dev/null || true)" || -n "${published:-}" ]] || { echo "FAIL $2 published something" >&2; exit 1; }
    rm -rf "$work/out$n"
}
refused 'does not have the digest' 'another suite.json' "sha256:$(printf '%064d' 0)" 1.0.0
refused 'must be named after its stable version' 'a development version' "$suite_digest" 1.0.0-dev.1
refused 'G-4 is open, not passed' 'an open gate' "$suite_digest" 1.0.0 '.gates["G-4"].outcome = "open"'
refused 'missing gates: G-9' 'a record without the approval' "$suite_digest" 1.0.0 'del(.gates["G-9"])'
refused 'the evidence of G-2 is for another candidate' 'evidence for another candidate' "$suite_digest" 1.0.0 \
    ".gates[\"G-2\"].candidate = \"sha256:$(printf '%064d' 0)\""
office='s/full load/REDUCED LOAD, not gate G-5/' refused 'does not show that the Office and presenter test passed at full load' \
    'the Office test at reduced load' "$suite_digest" 1.0.0
# A scanner that finds one seeded high vulnerability.
mkdir "$work/scanner"
cat >"$work/scanner/Dockerfile" <<DOCKER
FROM $python_image
ENTRYPOINT ["python", "-c", "import json; print(json.dumps({'Results': [{'Vulnerabilities': [{'Severity': 'HIGH', 'VulnerabilityID': 'CVE-0000-SEEDED', 'PkgName': 'seeded', 'InstalledVersion': '1'}]}]})); raise SystemExit(1)"]
DOCKER
docker build -q -t "$staging/seeded-scanner:test" "$work/scanner" >/dev/null
docker push -q "$staging/seeded-scanner:test" >/dev/null
seeded=$(docker image inspect "$staging/seeded-scanner:test" --format '{{range .RepoDigests}}{{println .}}{{end}}' | grep -m1 "^$staging/seeded-scanner@")
FP_TRIVY_IMAGE=$seeded refused 'CVE-0000-SEEDED' 'a seeded high vulnerability' "$suite_digest" 1.0.0
docker image rm "$staging/seeded-scanner:test" >/dev/null
# Another scanner: a stand-in for the official registry, and a foreign one anywhere.
for case in "ghcr.io/fuzzypeanut $seeded uses:only:the:committed:scanner" \
    "$destination aquasec/trivy@sha256:$(printf '%064d' 0) is:not:the:scanner"; do
    read -r registry other message <<<"$case"
    if FP_TRIVY_IMAGE=$other FP_RELEASE_KEYS=$work/no-keys bash tools/distribution/release.sh promote "$registry" \
        "$work/records/1.0.0.json" "$development" "$work/official.json" "$work/other-scanner" >"$work/log" 2>&1 ||
        [[ -e "$work/other-scanner" ]] || ! grep -qF "${message//:/ }" "$work/log"; then
        cat "$work/log" >&2; echo "FAIL $registry accepted the scanner $other" >&2; exit 1
    fi
done
# A scanner that finds nothing, for the later promotions here and in next-stable.sh: the check below scans the same image
# digests with the real one, which takes four minutes each time.
printf 'FROM %s\nENTRYPOINT ["echo", "{\\"Results\\": []}"]\n' "$python_image" >"$work/scanner/Dockerfile"
docker build -q -t "$staging/clean-scanner:test" "$work/scanner" >/dev/null
docker push -q "$staging/clean-scanner:test" >/dev/null
docker image inspect "$staging/clean-scanner:test" --format '{{range .RepoDigests}}{{println .}}{{end}}' |
    grep -m1 "^$staging/clean-scanner@" >"$work/clean-scanner"
# The age is that of the index made with the release. This check reads the tree that fetch_tree verified.
aged() { # JQ-FILTER MESSAGE
    local status=0
    rm -rf "$work/aged"
    cp -r "$tree" "$work/aged"
    jq "$1" "$tree/index.json" >"$work/aged/index.json"
    py python -B tools/distribution/promote.py candidate "$work/aged" "$candidate" "$suite_digest" >"$work/log" 2>&1 || status=$?
    [[ $status != 0 ]] && grep -qF "$2" "$work/log" || { cat "$work/log" >&2; echo "FAIL expected '$2'" >&2; exit 1; }
}
aged ".source.generatedAt = \"$(date -u -d '-31 days' +%Y-%m-%dT%H:%M:%SZ)\"" 'at most 30 days old'
aged '.source.serial += 1' 'its age is unknown'
pass 'an incomplete gate record, an Office test at reduced load, another suite.json, a development version, a seeded high vulnerability, a candidate of 31 days and a re-signed one are refused before a key is read'

# What the workflow runs before the owner is asked: every check, no key, nothing signed.
FP_CHECK_ONLY=1 FP_RELEASE_KEYS=$work/no-keys promote "$suite_digest" 1.0.0 || { tail -60 "$work/log" >&2; exit 1; }
grep -q 'Nothing was signed' "$work/log"
[[ ! -e "$work/out$n/site" ]]
rm -rf "$work/out$n"
pass 'the check alone needs no key and signs nothing'
FP_TRIVY_IMAGE=$(cat "$work/clean-scanner")
export FP_TRIVY_IMAGE

export FP_RELEASE_KEYS=$work/keys
# This docker refuses every command that makes an image, so a promotion that builds something fails.
mkdir "$work/bin"
cat >"$work/bin/docker" <<SH
#!/usr/bin/env bash
case "\${1:-}" in build|buildx|builder|commit|compose|import|load) echo "docker \$1 during a promotion" >&2; touch "$work/built"; exit 1 ;; esac
[[ "\${1:-} \${2:-}" != 'image build' ]] || { echo 'docker image build during a promotion' >&2; touch "$work/built"; exit 1; }
exec "$(command -v docker)" "\$@"
SH
chmod +x "$work/bin/docker"
PATH="$work/bin:$PATH" promote "$suite_digest" 1.0.0 || { tail -60 "$work/log" >&2; exit 1; }
cat "$work/log"
[[ ! -e "$work/built" ]] || { echo 'FAIL the promotion built something' >&2; exit 1; }
mv "$work/out$n" "$work/release"
site=$work/release/site
FP_PLAIN_HTTP=1 bash tools/distribution/release.sh publish "$work/release" "$destination"
published=1
# Into a file: grep -q closes a pipe early, and publish would then fail.
FP_PLAIN_HTTP=1 bash tools/distribution/release.sh publish "$work/release" "$destination" >"$work/log"
grep -q 'Pushing 0 artifacts' "$work/log"

count=0
while read -r name version index; do
    [[ "$name" != source ]] || continue
    base=$(awk -v name="$name" '$1 == name { print $5 }' tools/distribution/images.tsv)
    [[ "$(digest "$name" "$version")" == "$index" && "$(digest "$name" "$base-dev.${candidate##*-dev.}")" == "$index" ]] ||
        { echo "FAIL $name:$version is not the candidate's image" >&2; exit 1; }
    count=$((count + 1))
done <"$work/release/images.txt"
[[ $count == "$(awk '!/^#/ && NF' tools/distribution/images.tsv | wc -l)" ]]
pass "all $count images have the candidate's digest under their stable version"

py python -B - "$tree" "$site" "$candidate" "$suite_digest" <<'PYTHON'
import json, pathlib, sys, tarfile
old, new = map(pathlib.Path, sys.argv[1:3])
def packages(tree):
    index = json.loads((tree / "index.json").read_text())
    return {p["id"]: [(v, json.loads((tree / "blobs/sha256" / v["manifest"]["digest"][7:]).read_text())) for v in p["versions"]]
            for p in index["plugins"]}
before, after = packages(old), packages(new)
assert before.keys() == after.keys() and len(after) == 7
for name in after:
    (entry, manifest), = after[name]
    old_entry, old_manifest = next(v for v in before[name] if not v[0]["revoked"])
    assert entry["frontend"] == old_entry["frontend"] and entry["images"] == old_entry["images"], name
    assert old_manifest["version"].split("-")[0] == manifest["version"] == entry["version"], name
    assert manifest["integrity"]["keyId"] == "org.fuzzypeanut.stable-release-1", name
    for changed in (manifest, old_manifest):
        del changed["version"], changed["integrity"]["keyId"], changed["integrity"]["signature"]
    assert manifest == old_manifest, name
def others(tree):
    index = json.loads((tree / "index.json").read_text())
    return {path.name for path in (tree / "blobs/sha256").iterdir()} - \
        {v["manifest"]["digest"][7:] for p in index["plugins"] for v in p["versions"]}
assert others(old) == others(new), "a file that a package names is missing or was added"
suite, candidate = (json.loads((tree / "suite.json").read_text()) for tree in (new, old))
assert suite["candidate"] == {"version": sys.argv[3], "digest": sys.argv[4]} and suite["channel"] == "stable"
assert suite["platforms"]["amd64"]["images"] == candidate["platforms"]["amd64"]["images"] and suite["revision"] == candidate["revision"]
def files(tree):
    with tarfile.open(tree / "fuzzypeanut-installer.tar.gz") as bundle:
        return {m.name: (m.mode, m.type, bundle.extractfile(m).read() if m.isfile() else None) for m in bundle}
a, b = files(old), files(new)
assert a.keys() == b.keys()
assert {name for name in a if a[name] != b[name]} == {"tools/installer/official-release.json", "tools/installer/RELEASE"}
PYTHON
pass 'packages differ only in version, key ID and signature; frontends are equal; the installer differs only in its release description and version'
grep -q 'stable release' "$site/install.sh"
grep -qF 'in tools/installer/official-release-stable.json.' "$site/install.sh"
if grep -q 'not for production' "$site/install.sh"; then echo 'FAIL install.sh calls the stable release a development release' >&2; exit 1; fi

# The site then holds both trees, and the development tree is unchanged (A-4). The next release is compared with 1.0.0.
FP_PLAIN_HTTP=1 bash tools/distribution/release.sh pages "$destination" "$development" "$work/official.json" "$work/after" >/dev/null
diff -r "$work/before/pages/dev" "$work/after/pages/dev"
diff -r "$site" "$work/after/pages/stable"
pass 'the site holds the stable tree beside an unchanged development tree'
refused 'source:1.0.0 already exists' 'the same version again' "$suite_digest" 1.0.0
receipt=$work/release/packages-amd64.json
jq '.contacts.digest = "sha256:" + ("0" * 64)' "$receipt" >"$work/changed.json"
for case in "$receipt 1.0.0 not:above" "$work/changed.json 1.0.1 published:with:another:content"; do
    read -r packages version message <<<"$case"
    if py python -B tools/distribution/promote.py suite "$tree" "$packages" "$version" "$suite_digest" "$suite_digest" "$site/suite.json" >"$work/log" 2>&1; then
        echo "FAIL $version was accepted: $message" >&2; exit 1
    fi
    grep -qF "${message//:/ }" "$work/log" || { cat "$work/log" >&2; exit 1; }
done
pass 'a published version cannot be promoted again, nor an application version with another content'

# Both stable keys are replaced and the old publisher key is revoked, with 1.0.0 published (docs/release-keys.md). The
# candidate's applications are those of 1.0.0, and a new key signs them anew, which needs higher versions. So 1.0.0 is
# replaced here by a release of the same packages with lower versions, and with an earlier version revoked.
previous=$work/previous/site
mkdir -p "$work/previous" "$work/next/publisher" "$work/next/index"
cp -r "$site" "$previous"
py python -B - "$previous" <<'PYTHON'
import json, pathlib, sys
tree = pathlib.Path(sys.argv[1])
suite, index = (json.loads((tree / name).read_text()) for name in ("suite.json", "index.json"))
for package in suite["platforms"]["amd64"]["packages"].values():
    package["version"] = "0.9.0"
for plugin in index["plugins"]:
    entry, = plugin["versions"]
    plugin["versions"] = [{**entry, "version": "0.9.0"}, {**entry, "version": "0.8.0", "revoked": True, "revokedReason": "Loses data"}]
index["integrity"] = {}
(tree / "suite.json").write_text(json.dumps(suite))
(tree.parent / "index.json").write_text(json.dumps(index))
PYTHON
registry_tool() { docker run --rm --network none --user "$(id -u):$(id -g)" -v "$work:$work:ro" "$staging/registry@$(awk '$1 == "registry" { print $3 }' "$work/release/images.txt")" "$@"; }
registry_tool sign-index "$work/previous/index.json" "$work/keys/index/index.key" >"$previous/index.json"
bash tools/distribution/sign-suite-candidate.sh "$previous/suite.json" "$work/keys/publisher/publisher.key" >"$previous/suite.sig"
(cd "$work/previous" && docker run --rm --network host --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$work:$work" -w "$PWD" \
    "$(sed -n 's/^oras_image=//p' "$repo/tools/distribution/release.sh")" push --plain-http \
    --artifact-type application/vnd.fuzzypeanut.source.v1 "$destination/source:stable" site >/dev/null)

chmod 700 "$work/next" "$work/next/publisher" "$work/next/index"
for key in publisher index; do py openssl genpkey -algorithm ED25519 -out "$work/next/$key/$key.key"; done
description=$work/next.json
cp "$work/official.json" "$description"
keytool() { py python -B tools/distribution/release-keys.py "$@"; }
keytool add-publisher "$description" "$work/next/publisher/publisher.key" org.fuzzypeanut.stable-release-2
keytool sign-with "$description" org.fuzzypeanut.stable-release-2
keytool revoke-publisher "$description" org.fuzzypeanut.stable-release-1
keytool index-key "$description" "$work/next/index/index.key" org.fuzzypeanut.stable-index-2
refused 'name the last release in the release description' 'a key change that does not name the last release' "$suite_digest" 1.1.0
keytool previous "$description" "$previous/suite.json" "$previous/index.json"
FP_RELEASE_KEYS=$work/next promote "$suite_digest" 1.1.0 || { tail -60 "$work/log" >&2; exit 1; }
index=$work/out$n/site/index.json
jq -e '.source.serial as $serial | [.plugins[].versions] | length == 7 and all(
    [.[] | {version, revoked, revokedReason}] == [{version: "1.0.0", revoked: false, revokedReason: null},
        {version: "0.9.0", revoked: true, revokedReason: "signed by a withdrawn publisher key"},
        {version: "0.8.0", revoked: true, revokedReason: "Loses data"}])' "$index" >/dev/null ||
    { jq -c '.plugins[].versions[] | {version, revoked, revokedReason}' "$index" >&2; echo 'FAIL a revocation was lost' >&2; exit 1; }
registry_tool verify-index "$index" "$(keytool fingerprint "$description")" --select org.fuzzypeanut.contacts 1.0.0 >/dev/null
FP_PLAIN_HTTP=1 bash tools/distribution/release.sh publish "$work/out$n" "$destination" >/dev/null
FP_PLAIN_HTTP=1 bash tools/distribution/release.sh pages "$destination" "$development" "$description" "$work/rotated" >/dev/null
diff -r "$work/out$n/site" "$work/rotated/pages/stable"
diff -r "$work/before/pages/dev" "$work/rotated/pages/dev"
pass 'after a change of both stable keys the next release is promoted with the new ones: it carries the earlier revocations forward and revokes what the old publisher key signed'

# 1.1.0 is withdrawn. The same candidate under a higher version would bring its packages back, so it is refused.
rm -rf "$work/index-only"
install -d -m 700 "$work/index-only" "$work/index-only/index"
cp "$work/next/index/index.key" "$work/index-only/index/"
FP_PLAIN_HTTP=1 FP_RELEASE_KEYS=$work/index-only bash tools/distribution/release.sh revoke "$destination" "$(date -u +%s)" \
    "$description" "$work/withdrawn" 1.1.0 'Does not start' >/dev/null
jq -e '[.plugins[].versions[] | select(.version == "1.0.0" and .revoked)] | length == 7' "$work/withdrawn/site/index.json" >/dev/null
refused 'was revoked. Raise the base version' 'the candidate of a withdrawn release' "$suite_digest" 1.1.1
pass 'the candidate of a withdrawn release cannot be promoted again: its application versions are revoked'
docker image rm --no-prune "$staging/clean-scanner:test" >/dev/null
