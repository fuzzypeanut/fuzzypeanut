#!/usr/bin/env bash
# Installs an Office plugin package on the platform its repository pins, the way an operator does (PRD 0052 R-4). The
# platform's own Compose installer runs first, at the commit in the plugin's compat/suite.json, and installs its own
# build of the plugin. Then, in the Shells only (tests/install-plugin.mjs): a resource is created, that build is
# uninstalled with its data kept, the package's signed source is added, its publisher trusted, and the package is
# installed with one confirmation. The platform fetches, verifies, admits, provisions and activates it. The kept
# resource must then be served through the Gateway and listed by the module mounted in the workspace.
#
#   bash tools/distribution/install-plugin.sh PLUGIN PACKAGE
#
# PLUGIN is the plugin repository's checkout; PACKAGE is the output of check-plugin-package.sh. The plugin must
# provide the Office resources API (POST and GET /resources). CI ONLY: it installs a complete platform on this host
# (Compose project "fuzzypeanut", ports 8443 and 8444) and needs a disposable machine. It refuses to run unless
# CI=true. Optional: FP_BUILD_CACHE (BuildKit cache for the platform images, such as type=gha), FP_EVIDENCE.
set -euo pipefail
[[ "${CI:-}" == true ]] || { echo 'install-plugin.sh installs a whole platform; it runs only in CI (CI=true).' >&2; exit 2; }
[[ $# == 2 && -s "$1/compat/suite.json" && -s "$2/manifest.json" && -s "$2/trust.json" && -d "$2/blobs" ]] ||
    { echo 'Usage: install-plugin.sh PLUGIN PACKAGE' >&2; exit 2; }
tools=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
plugin=$(realpath "$1")
package=$(realpath "$2")
python=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
suite() { sed -n "s/.*\"$1\": \"\([^\"]*\)\".*/\1/p" "$plugin/compat/suite.json" | head -1; }
work=$(mktemp -d)
chmod 0755 "$work"
platform=$work/platform state=$work/state
export FP_HOME=$work/fuzzypeanut FP_CARGO_JOBS=4
evidence=${FP_EVIDENCE:-$work/evidence}
mkdir -p "$evidence" "$state"
step() { printf '\n== %s\n' "$*"; }

diagnostics() {
    [[ $? == 0 ]] && return
    bash "$platform/tools/installer/suite.sh" status || true
    for container in $(docker ps -aq --filter label=com.docker.compose.project=fuzzypeanut) \
                     $(docker ps -aq --filter label=fuzzypeanut.io/execution); do
        echo "== $(docker inspect --format '{{.Name}} {{.State.Status}}' "$container")"
        docker logs --tail 40 "$container" 2>&1 || true
    done
}
trap diagnostics EXIT

step "Platform $(suite commit)"
git init -q "$platform"
git -C "$platform" fetch -q --depth 1 "$(suite repository)" "$(suite commit)"
git -C "$platform" -c advice.detachedHead=false checkout -q FETCH_HEAD
# The installer signs locally built images by digest, which needs the containerd image store.
if ! docker info --format '{{json .DriverStatus}}' | grep -q io.containerd.snapshotter.v1; then
    if sudo test -f /etc/docker/daemon.json; then sudo cat /etc/docker/daemon.json; else echo '{}'; fi |
        docker run --rm -i --network none "$python" python -c 'import json, sys
config = json.load(sys.stdin); config.setdefault("features", {})["containerd-snapshotter"] = True; print(json.dumps(config))' \
        >"$work/daemon.json"
    sudo install -m 0644 "$work/daemon.json" /etc/docker/daemon.json
    sudo systemctl restart docker
fi
docker build -q -t fp-ci-browser:local -f "$platform/components/shell/tests/Dockerfile" "$platform/components/shell" >/dev/null

step 'Installing the platform with its own installer (Compose)'
started=$(date +%s)
# CI logs are public, and the installer ends with the first administrator's one-time enrollment invitation. The log gets
# the output without any line that is only such a 43-character token; the check fails if the invitation shows anyway.
bash "$platform/tools/installer/suite.sh" install 2>&1 | tee "$work/install.out" |
    sed -u -E '/^[[:space:]]*[A-Za-z0-9_-]{43}[[:space:]]*$/d' | tee "$work/install.log"
shown=0
grep -qF -f "$FP_HOME/runtime/credentials/enrollment-invitation" "$work/install.log" || shown=$?
[[ -s "$FP_HOME/runtime/credentials/enrollment-invitation" && $shown == 1 ]] ||
    { echo 'FAIL the log shows the enrollment invitation, or that could not be checked' >&2; exit 1; }
echo "PASS the platform installed in $(( $(date +%s) - started )) s"

step 'Publishing the package as a local directory source'
# What an operator does with a downloaded or mirrored source tree: copy it under the installation's sources
# directory, readable by the fetcher (group 999). Everything else happens in the Shells.
name=candidate
docker run --rm --network none --user "$(id -u):$(id -g)" -v "$tools:/tools:ro" -v "$package:/package:ro" \
    -v "$work:/work" "$python" python -B /tools/local-source.py /package /work/release "$name" \
    "$(docker version --format '{{.Server.Arch}}')"
docker run --rm --network none -v "$work/release/site:/site:ro" -v "$FP_HOME/runtime/sources:/sources" "$python" sh -ec '
    target=/sources/$1
    install -d -o "$2" -g 999 -m 0750 "$target" "$target/blobs" "$target/blobs/sha256"
    for blob in /site/blobs/sha256/*; do install -o "$2" -g 999 -m 0440 "$blob" "$target/blobs/sha256/"; done
    install -o "$2" -g 999 -m 0640 /site/index.json "$target/index.json"' sh "$name" "$(id -u)"
cp "$work/release/install.json" "$state/install.json"
install -m 0600 "$FP_HOME/runtime/credentials/enrollment-invitation" "$state/enrollment-invitation"

# The controller can attach a workload network during any browser request.
# Use the pinned installer's isolated Chromium network for both phases.
browser_image=fp-ci-browser:local
# shellcheck source=/dev/null
source "$platform/tools/installer/tests/browser.sh"
browser() {
    browser_run \
        -e FP_APP_ORIGIN=https://fp-app.localhost:8443 -e FP_ADMIN_ORIGIN=https://fp-admin.localhost:8444 \
        -e FP_ORGANIZATION=household -v "$state:/state" -v "$evidence:/evidence" \
        -v "$1:/fixture-test/test.mjs:ro" -- /fixture-test/test.mjs "${@:2}"
}

step 'Enrolling the first administrator (the platform'"'"'s own browser test)'
browser "$platform/tools/installer/tests/suite-browser.mjs" enroll
step "Replacing the platform's build with the package in the Administrative Shell"
browser "$tools/tests/install-plugin.mjs"
printf '\nThe package installed from its signed source and serves through the Gateway.\n'
