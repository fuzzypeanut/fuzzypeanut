#!/usr/bin/env bash
# The released installer's channel and platform refusals (PRD 0095 R-4, R-16; A-3, A-10), without images, a registry or
# release keys: disposable installer bundles of each channel with test-only keys, real plan.sh and release-keys.py runs
# and the functions of release.sh. release.yml repeats the refusals with a whole dry-run release.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
repo=$PWD
image=python@sha256:8ecf205d1da0963036b80808e1d91b2a92c6eb305ecf9e663b5b4934e33d0f1f
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
pass() { printf 'PASS %s\n' "$*"; }
py() { docker run -i --rm --network none --user "$(id -u):$(id -g)" -v "$repo:$repo:ro" -v "$work:$work" "$image" "$@"; }

# WORK/CHANNEL is an unpacked installer bundle; WORK/tree-CHANNEL serves its own release. The stable release and its keys
# exist only here.
mkdir "$work/keys"
for channel in development stable; do
    mkdir -p "$work/$channel/tools/distribution" "$work/tree-$channel"
    cp -r tools/installer "$work/$channel/tools/installer"
    cp tools/distribution/release-keys.py "$work/$channel/tools/distribution/"
    echo amd64 >"$work/$channel/tools/installer/ARCHITECTURES"
    printf 'bundle of %s\n' "$channel" >"$work/$channel/fuzzypeanut-installer.tar.gz"
    official=$work/$channel/tools/installer/official-release.json
    # Without the keys that the committed file trusts besides its own; the tests below add the ones they need.
    jq '.overlapPublishers = [] | .revokedPublishers = []' tools/installer/official-release.json >"$official"
    if [[ $channel == stable ]]; then
        version=1.0.0
        jq '.overlapPublishers = [] | .revokedPublishers = [] | .channel = "stable" | .notice = "stable release" | .source.name = "fuzzypeanut-stable" |
            .source.indexKeyId = "org.fuzzypeanut.stable-index-1" | .publisher.keyId = "org.fuzzypeanut.stable-release-1"' \
            tools/installer/official-release.json >"$official"
    else
        version=0.1.0-dev.7
    fi
    echo "$version" >"$work/$channel/tools/installer/RELEASE"
    for key in publisher index; do py openssl genpkey -algorithm ED25519 -out "$work/keys/$channel-$key.key"; done
    py python -B "$repo/tools/distribution/release-keys.py" fill "$official" "$work/keys/$channel-publisher.key" "$work/keys/$channel-index.key"
    jq -n --slurpfile official "$official" '{source: {name: $official[0].source.name}}' >"$work/tree-$channel/index.json"
    py python -B - "$channel" "$version" "sha256:$(sha256sum "$work/$channel/fuzzypeanut-installer.tar.gz" | cut -d' ' -f1)" \
        >"$work/tree-$channel/suite.json" <<PYTHON
import json, sys
sys.path.insert(0, "$repo/tools/installer")
from plan import CORE, DEPENDENCIES
channel, version, bundle = sys.argv[1:]
digest = "sha256:" + "a" * 64
images = {name: f"ghcr.io/fuzzypeanut/{name}@{digest}" for name in CORE | DEPENDENCIES.keys()}
images |= {"postgres": f"docker.io/library/postgres@{digest}"}
suite = {"schemaVersion": 1, "version": version, "channel": channel, "revision": "c" * 40,
         "installer": {"fuzzypeanut-installer.tar.gz": bundle, "install.sh": digest},
         "platforms": {"amd64": {"images": images,
                                 "packages": {app: {"version": "1.0.0", "digest": digest} for app in DEPENDENCIES}}}}
if channel == "stable":
    suite["candidate"] = {"version": "0.1.0-dev.7", "digest": digest}
print(json.dumps(suite))
PYTHON
done
sign() { py openssl pkeyutl -sign -rawin -inkey "$work/keys/$1-publisher.key" -in "$2/suite.json" -out "$2/suite.sig"; }
for channel in development stable; do
    sign "$channel" "$work/tree-$channel"
    # The channel's own release signed with the other channel's key, and the other's release signed with this one's.
    other=stable; [[ $channel == development ]] || other=development
    cp -r "$work/tree-$channel" "$work/tree-$channel-foreign-key"
    sign "$other" "$work/tree-$channel-foreign-key"
done

revoked_keys='{}' trusted_key=
# Runs COMMAND of CHANNEL's release.sh against TREE, for a host of architecture ARCH, with an installation of VERSION.
installer() {
    local channel=$1 tree=$2 arch=$3 version=$4 bundle=$work/$1
    shift 4
    rm -rf "$work/home"
    mkdir -p "$work/home/release" "$work/home/state"
    if [[ -n "$version" ]]; then
        touch "$work/home/state/directory"
        echo "$version" >"$work/home/tag"
    fi
    (cd "$bundle"
     # shellcheck disable=SC2034  # read by release.sh
     home=$work/home state=$work/home/state checkout=$bundle installer=tools/installer python_image=$image FP_MIRROR=$tree
     say() { printf '%s\n' "$*"; }
     fail() { printf '%s\n' "$*" >&2; exit 1; }
     architecture() { echo "$arch"; }
     update() { echo 'UPDATE STARTED'; }
     # The Registry's revoked publisher keys (suite.sh); rollback-trust.sh checks how they are read.
     revoked_publishers() { [[ "$revoked_keys" != unreadable ]] && printf '%s\n' "$revoked_keys"; }
     # Whether the Registry trusts the key KEY_ID with PUBLIC_KEY (suite.sh): trusted_key names the one it does.
     trusts_publisher() { [[ "$trusted_key" != unreadable ]] || return; if [[ "$1 $2" == "$trusted_key" ]]; then echo t; else echo f; fi; }
     # shellcheck disable=SC1090
     source <(sed -n '/^release_kind() {$/,/^}$/p; /^refuse_other_channel() {$/,/^}$/p; /^refuse_unfinished_restore() {$/,/^}$/p' tools/installer/suite.sh)
     # shellcheck source=tools/installer/release.sh
     source tools/installer/release.sh
     "$@")
}
refused() {
    local expected=$1 before output status=0
    shift
    output=$(installer "$@" 2>&1) || status=$?
    [[ $status == 1 && "$output" == *"$expected"* && "$output" == *'Nothing was '* && "$output" != *'UPDATE STARTED'* ]] ||
        { printf 'Expected a refusal with: %s\nGot (%s): %s\n' "$expected" "$status" "$output" >&2; exit 1; }
    # No refusal reaches the installation.
    [[ ! -e "$work/home/verified-plan" && ! -e "$work/home/installers" && ! -e "$work/home/update-in-progress" ]]
}

declare -A version=([development]=0.1.0-dev.7 [stable]=1.0.0) older=([development]=0.1.0-dev.6 [stable]=1.0.0)
declare -A name=([development]=fuzzypeanut-development-not-for-production [stable]=fuzzypeanut-stable)
declare -A shown=([development]='This is a development release, not for production; a stable release was expected'
    [stable]='This is a stable release; a development release was expected')
for channel in development stable; do
    other=stable; [[ $channel == development ]] || other=development
    installer "$channel" "$work/tree-$channel" amd64 '' release_verify amd64
    installer "$channel" "$work/tree-$channel" amd64 '' release_check_source "$work/tree-$channel/index.json"
    pass "$channel: its own signed suite and index name are accepted"

    refused 'is not a release signed by the FuzzyPeanut publisher key' \
        "$channel" "$work/tree-$channel-foreign-key" amd64 '' release_verify amd64
    refused 'is not a release signed by the FuzzyPeanut publisher key' \
        "$channel" "$work/tree-$channel-foreign-key" amd64 "${older[$channel]}" release_update
    pass "$channel: a release signed with the $other key is refused, on install and update"

    # The other channel's suite, signed with a key this installer does trust.
    refused "${shown[$other]}" "$channel" "$work/tree-$other-foreign-key" amd64 '' release_verify amd64
    refused "${shown[$other]}" "$channel" "$work/tree-$other-foreign-key" amd64 "${older[$channel]}" release_update
    pass "$channel: a $other suite is refused even when signed with the $channel key, on install and update"

    refused "is ${name[$other]}, but this installer belongs to ${name[$channel]}" \
        "$channel" "$work/tree-$other" amd64 '' release_check_source "$work/tree-$other/index.json"
    pass "$channel: a $other index is refused by its signed name"

    refused "this installation runs the $other release ${version[$other]}" \
        "$channel" "$work/tree-$channel" amd64 "${version[$other]}" release_update
    refused 'this installation was built from source revision 0123456789ab' \
        "$channel" "$work/tree-$channel" amd64 0123456789ab release_update
    pass "$channel: its installer does not update a $other or a source-built installation"

    refused 'supports only Linux AMD64 (x86-64); ARM64 is not supported yet' \
        "$channel" "$work/tree-$channel" arm64 '' release_verify arm64
    refused 'supports only Linux AMD64 (x86-64); ARM64 is not supported yet' \
        "$channel" "$work/tree-$channel" arm64 "${older[$channel]}" release_update
    pass "$channel: an ARM64 host is refused, on install and update"
done
output=$(installer development "$work/tree-development" amd64 0.1.0-dev.6 release_update)
[[ "$output" == *'UPDATE STARTED'* ]]
pass 'development: an update from an earlier development release still starts'

# PRD 0095 R-18: an administrator revoked the key that this installer trusts. A release signed with it, which a thief
# can make, is refused under any key ID, and so is an update when the Registry cannot be asked.
own=$(jq -c .publisher "$work/development/tools/installer/official-release.json")
for key_id in "$(jq -r .keyId <<<"$own")" org.fuzzypeanut.other-id; do
    revoked_keys=$(jq -c --arg id "$key_id" '{($id): {public_key: .publicKey, status: "revoked"}}' <<<"$own")
    refused 'every publisher key this installer trusts was revoked on this installation' \
        development "$work/tree-development" amd64 0.1.0-dev.6 release_update
done
revoked_keys=unreadable
refused 'The Registry cannot be asked which publisher keys were revoked' \
    development "$work/tree-development" amd64 0.1.0-dev.6 release_update
revoked_keys='{}'
pass 'development: an update signed with a publisher key revoked on this installation is refused'

# PRD 0095 R-12, A-16: the oldest supported stable release, 1.0.0, is offered a release that skips one. Its own
# release_update verifies the newer release and hands over to that release's installer, here a stand-in that records the
# call. Updating the data itself needs whole releases: release-smoke.sh does that for one pair of releases.
offer() { # VERSION KEY: a stable tree of VERSION, signed with KEY
    local tree=$work/tree-stable-$1 bundle=$work/bundle-$1
    mkdir -p "$bundle/tools/installer" "$tree"
    echo "$1" >"$bundle/tools/installer/RELEASE"
    printf 'echo "INSTALLER %s RUNS $* (FP_SUITE_TAG=${FP_SUITE_TAG:-unset})"\n' "$1" >"$bundle/tools/installer/suite.sh"
    tar -czf "$tree/fuzzypeanut-installer.tar.gz" -C "$bundle" tools
    jq --arg version "$1" --arg bundle "sha256:$(sha256sum "$tree/fuzzypeanut-installer.tar.gz" | cut -d' ' -f1)" \
        '.version = $version | .installer["fuzzypeanut-installer.tar.gz"] = $bundle' "$work/tree-stable/suite.json" >"$tree/suite.json"
    sign "$2" "$tree"
}
offer 1.2.0 stable
output=$(FP_SUITE_TAG=1.0.0 installer stable "$work/tree-stable-1.2.0" amd64 1.0.0 release_update)
[[ "$output" == *'INSTALLER 1.2.0 RUNS update (FP_SUITE_TAG=unset)'* && "$(cat "$work/1.2.0/tools/installer/RELEASE")" == 1.2.0 ]] ||
    { printf '%s\n' "$output" >&2; exit 1; }
pass 'stable: 1.0.0 updates directly to 1.2.0, with the installer of 1.2.0'

# PRD 0095 R-11: from development to stable, and never back. The last development release commits the stable publisher key
# beside its own, and the stable installer goes on only if the installation trusts that key.
offer 1.4.0 stable
refused 'is not a release signed by the FuzzyPeanut publisher key' \
    development "$work/tree-stable-1.4.0" amd64 0.1.0-dev.7 release_update
[[ ! -e "$work/1.4.0" ]]
cp "$work/development/tools/installer/official-release.json" "$work/official.development"
py python -B "$repo/tools/distribution/release-keys.py" add-publisher "$work/development/tools/installer/official-release.json" \
    "$work/keys/stable-publisher.key" org.fuzzypeanut.stable-release-1
output=$(installer development "$work/tree-stable-1.4.0" amd64 0.1.0-dev.7 release_update)
[[ "$output" == *'INSTALLER 1.4.0 RUNS update'* ]] || { printf '%s\n' "$output" >&2; exit 1; }
rm -r "$work/1.4.0"
refused 'made from the development release 0.1.0-dev.7, and this installation runs the newer 0.1.0-dev.99' \
    development "$work/tree-stable-1.4.0" amd64 0.1.0-dev.99 release_update
# A stable release at the installer's own development address, where nobody asked for one.
cp "$work/development/tools/installer/official-release.json" "$work/official.trusting"
jq --arg url "$work/tree-stable-1.4.0" '.source.url = $url' "$work/official.trusting" >"$work/development/tools/installer/official-release.json"
refused 'is the address of the development releases, but it offers the stable release 1.4.0' \
    development "$work/tree-stable-1.4.0" amd64 0.1.0-dev.7 release_update
cp "$work/official.trusting" "$work/development/tools/installer/official-release.json"
[[ ! -e "$work/1.4.0" ]]
# Each key signs only its own channel.
refused "${shown[stable]}" development "$work/tree-stable-foreign-key" amd64 0.1.0-dev.6 release_update
refused "${shown[development]}" development "$work/tree-development-foreign-key" amd64 0.1.0-dev.6 release_update
output=$(installer development "$work/tree-development" amd64 0.1.0-dev.6 release_update)
[[ "$output" == *'UPDATE STARTED'* ]]
refused 'this installation runs the stable release 1.0.0' development "$work/tree-development" amd64 1.0.0 release_update
cp "$work/official.development" "$work/development/tools/installer/official-release.json"
pass 'development: an installer that commits the stable key hands over to a stable release that was asked for and is not older than the installation; without the key it refuses, and neither key signs the other channel'
trusted_key="org.fuzzypeanut.stable-release-1 $(jq -r .publisher.publicKey "$work/stable/tools/installer/official-release.json")"
output=$(installer stable "$work/tree-stable" amd64 0.1.0-dev.7 release_update)
[[ "$output" == *'UPDATE STARTED'* ]] || { printf '%s\n' "$output" >&2; exit 1; }
# The code of 1.0.0 is that of its candidate, 0.1.0-dev.7. A newer development release would go back to older code.
for installed in 0.1.0-dev.8 0.1.0-dev.99; do
    refused "made from the development release 0.1.0-dev.7, and this installation runs the newer $installed" \
        stable "$work/tree-stable" amd64 "$installed" release_update
    refused 'Wait for the next stable release' stable "$work/tree-stable" amd64 "$installed" release_update
done
output=$(installer stable "$work/tree-stable" amd64 0.1.0-dev.6 release_update)
[[ "$output" == *'UPDATE STARTED'* ]] || { printf '%s\n' "$output" >&2; exit 1; }
refused "${shown[development]}" stable "$work/tree-development-foreign-key" amd64 0.1.0-dev.6 release_update
trusted_key="org.fuzzypeanut.stable-release-1 $(jq -r .publisher.publicKey "$work/development/tools/installer/official-release.json")"
refused 'does not trust the key of the stable releases' stable "$work/tree-stable" amd64 0.1.0-dev.7 release_update
trusted_key=unreadable
refused 'The Registry cannot be asked which publisher keys it trusts' stable "$work/tree-stable" amd64 0.1.0-dev.7 release_update
trusted_key=
pass 'stable: the installer updates a development installation only if that trusts its publisher key and is not newer than the candidate of the stable release'

# The publisher key was rotated in two steps since: 1.0.0 commits the new key as its overlap key, or does not know it.
py openssl genpkey -algorithm ED25519 -out "$work/keys/rotated-publisher.key"
offer 1.3.0 rotated
refused 'is not a release signed by the FuzzyPeanut publisher key' \
    stable "$work/tree-stable-1.3.0" amd64 1.0.0 release_update
[[ ! -e "$work/1.3.0" ]]
cp "$work/stable/tools/installer/official-release.json" "$work/official.saved"
py python -B "$repo/tools/distribution/release-keys.py" add-publisher "$work/stable/tools/installer/official-release.json" \
    "$work/keys/rotated-publisher.key" org.fuzzypeanut.stable-release-2
output=$(installer stable "$work/tree-stable-1.3.0" amd64 1.0.0 release_update)
[[ "$output" == *'INSTALLER 1.3.0 RUNS update'* ]] || { printf '%s\n' "$output" >&2; exit 1; }
cp "$work/official.saved" "$work/stable/tools/installer/official-release.json"
pass 'stable: 1.0.0 updates to a release signed with a rotated key only if it carries that key, and otherwise changes nothing'

# The stable tree of 1.0.0 is older than what this installation runs, and is refused.
refused 'older than the installed 1.2.0' stable "$work/tree-stable" amd64 1.2.0 release_update
pass 'stable: a tree that goes back to an older release is refused'

# suite.sh itself, with stand-ins for Docker and the cluster tools, on both targets. Loading or running anything fails.
mkdir "$work/bin"
cat >"$work/bin/docker" <<'SH'
#!/bin/sh
case "$*" in
  *'.Server.Version'*) echo 28.0.0 ;;
  *'.Server.Os'*) echo "linux/$FP_TEST_ENGINE" ;;
  *'.Server.Arch'*) echo "$FP_TEST_ENGINE" ;;
  *DriverStatus*) echo io.containerd.snapshotter.v1 ;;
  info | 'compose version') ;;
  *) exit 9 ;;
esac
SH
cat >"$work/bin/kubectl" <<'SH'
#!/bin/sh
case "$*" in
  *current-context*) echo fixture ;;
  *cluster.server*) echo https://cluster.invalid:6443 ;;
  *metadata.uid*) echo fixture-uid ;;
  *can-i*) echo yes ;;
  *api-resources*) echo validatingadmissionpolicies.admissionregistration.k8s.io ;;
esac
SH
printf '#!/bin/sh\nexit 0\n' | tee "$work/bin/helm" >"$work/bin/fixture-ctr"
chmod 0755 "$work"/bin/*
suite() { # CHANNEL TARGET ENGINE COMMAND...
    local bundle=$work/$1 target=$2 engine=$3
    shift 3
    status=0
    output=$(PATH="$work/bin:$PATH" FP_TEST_ENGINE=$engine FP_TARGET=$target FP_CTR=fixture-ctr KUBECONFIG=$work/kubeconfig \
        FP_HOME="$work/suite-home" FP_MIRROR="$work" bash "$bundle/tools/installer/suite.sh" "$@" 2>&1) || status=$?
}
contents() { (cd "$work/suite-home" && find . -type f -exec sha256sum {} + | sort; find . | sort); }
for target in compose helm; do
    for command in install restore mirror; do
        rm -rf "$work/suite-home"
        suite development "$target" arm64 "$command" "$work/mirror"
        [[ $status == 1 && ! -e "$work/suite-home" && ! -e "$work/mirror" &&
           "$output" == *'Linux AMD64 (x86-64) only; ARM64 is not supported yet. Nothing was changed.'* ]] ||
            { printf '%s %s: %s\n' "$target" "$command" "$output" >&2; exit 1; }
    done
    pass "$target: install, restore and mirror on an ARM64 Docker engine are refused before FP_HOME is created"

    rm -rf "$work/suite-home"
    suite development "$target" amd64 restore "$work" --replace-data
    [[ $status == 1 && ! -e "$work/suite-home" && "$output" == *'is not a complete backup. Nothing was changed.'* ]] ||
        { printf '%s: %s\n' "$target" "$output" >&2; exit 1; }
    pass "$target: restore into an empty FP_HOME refuses an unusable backup and records nothing"

    # An installation of the other channel, or of a clone, that stopped before its plan was verified, stopped after the
    # release stage, or is complete.
    for channel in development stable; do
        other=stable; [[ $channel == development ]] || other=development
        for tag in "${version[$other]}" 0123456789ab; do
            expected="this installation runs the $other release $tag"
            [[ $tag == *.* ]] || expected="this installation was built from source revision $tag"
            for stage in unverified release directory; do
                rm -rf "$work/suite-home"
                mkdir -p "$work/suite-home/state" "$work/suite-home/release"
                echo "$tag" >"$work/suite-home/tag"
                if [[ $stage != unverified ]]; then
                    mkdir "$work/suite-home/verified-plan"
                    echo '{}' >"$work/suite-home/verified-plan/plan.json"
                    echo "$tag" >"$work/suite-home/state/release"
                fi
                [[ $stage != directory ]] || touch "$work/suite-home/state/directory"
                before=$(contents)
                suite "$channel" "$target" amd64 install
                [[ $status == 1 && "$output" == *"$expected"*'Nothing was changed.'* && "$(contents)" == "$before" ]] ||
                    { printf '%s %s over %s (%s): %s\n' "$target" "$channel" "$tag" "$stage" "$output" >&2; exit 1; }
            done
        done
        # Its own channel is not refused: the run goes on to the stand-in Docker, which runs nothing.
        rm -rf "$work/suite-home"
        mkdir -p "$work/suite-home/state"
        echo "${version[$channel]}" >"$work/suite-home/tag"
        suite "$channel" "$target" amd64 install
        [[ "$output" == *"Fetching FuzzyPeanut ${version[$channel]}"* && "$output" != *'this installation'* ]] ||
            { printf '%s\n' "$output" >&2; exit 1; }
        pass "$target: the $channel installer refuses an unfinished or complete $other or source-built installation and changes nothing, and resumes its own"
    done
done

# The release tools make only development releases, whatever keys they are given, and stop before they read one.
# Re-signing an existing stable index is another matter (tools/distribution/tests/resign.sh).
mkdir -p "$work/no-keys"
status=0
output=$(FP_RELEASE_KEYS="$work/no-keys" bash tools/distribution/release.sh stage "$work/no-keys" 1 \
    "$work/stable/tools/installer/official-release.json" "$work/out-stage" 2>&1) || status=$?
[[ $status == 1 && "$output" == *'makes only development releases'* && -z "$(ls -A "$work/out-stage")" ]] ||
    { printf '%s\n' "$output" >&2; exit 1; }
pass 'release.sh stage refuses a stable release description before it reads a key'

# A-10: install.sh on a simulated aarch64 host, with a curl that records any call.
for tool in curl tar openssl; do printf '#!/bin/sh\necho "%s $*" >>%q\nexit 7\n' "$tool" "$work/called" >"$work/bin/$tool"; done
chmod 0755 "$work"/bin/*
bootstrap() { # MACHINE NOTICE ARCHITECTURES
    printf '#!/bin/sh\necho %s\n' "$1" >"$work/bin/uname"
    chmod 0755 "$work/bin/uname"
    sed -e "s/@FP_RELEASE_NOTICE@/$2/g" -e "s/@FP_RELEASE_ARCHITECTURES@/$3/g" -e 's/@FP_RELEASE_VERSION@/0.1.0-dev.7/g' \
        -e 's|@FP_RELEASE_URL@|https://example.invalid/dev/|g' tools/installer/install.sh.in >"$work/install.sh"
    status=0
    output=$(PATH="$work/bin:$PATH" FP_INSTALLER_DIR="$work/unpacked" bash "$work/install.sh" 2>&1) || status=$?
}
notice=$(jq -er .notice tools/installer/official-release.json)
for machine in aarch64 arm64 riscv64; do
    bootstrap "$machine" "$notice" amd64
    [[ $status == 1 && ! -e "$work/called" && ! -e "$work/unpacked" && "$output" == *'development release, not for production'* &&
       "$output" == *'Linux AMD64 (x86-64) only; ARM64 is not supported yet'* && "$output" == *'Nothing was downloaded or changed'* ]] ||
        { printf '%s\n' "$output" >&2; exit 1; }
done
# An AMD64 host is told the same and goes on, here to the stand-in openssl.
bootstrap x86_64 "$notice" amd64
[[ -s "$work/called" && "$output" == *'Linux AMD64 (x86-64) only; ARM64 is not supported yet'* ]]
pass 'install.sh names the channel and the only platform, and refuses any other machine before it calls a tool'
