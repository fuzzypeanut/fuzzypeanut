#!/usr/bin/env bash
# Tests of fp (PRD 0096): unit tests, then the real binary against the Registry's and cookiecutter's answers.
#   FP_TEST_REGISTRY_IMAGE   an image of this checkout's Registry; built here when unset
#   FP_TEST_TEMPLATES        where plugin-template-{rust,typescript,python} are fetched from; default GitHub
# The network is used only to build, to fetch the pinned templates and to install the locked cookiecutter. The cases
# run without a network, without capabilities, on a read-only root and as this user.
set -euo pipefail
export LC_ALL=C
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
python=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
templates=${FP_TEST_TEMPLATES:-https://github.com/fuzzypeanut}
work=$(mktemp -d)
id=fp-cli-test-$$
cleanup() {
    docker rm -f "$id-fp" "$id-registry" >/dev/null 2>&1 || true
    docker image rm "$id:local" "$id-registry:local" >/dev/null 2>&1 || true
    chmod -R u+w "$work"
    rm -rf -- "$work"
}
trap cleanup EXIT

# The rules are shared source files. They must also run on the same crate versions.
packages() { awk '/^name = /{name=$3} /^version = /{print name, $3}' "$1" | sort; }
drift=$(comm -13 <(packages components/registry/Cargo.lock) <(packages components/cli/Cargo.lock) |
    while read -r name version; do
        ! grep -q "^name = $name\$" components/registry/Cargo.lock || echo "$name $version"
    done)
[[ -z "$drift" ]] || { printf 'FAIL these crates differ from the Registry lock file:\n%s\n' "$drift" >&2; exit 1; }
echo 'PASS fp and the Registry lock the same versions of their common crates'
if grep -Eq '^name = "(tokio|mio|socket2|hyper|reqwest|ureq|curl|rustls|native-tls|openssl)"' components/cli/Cargo.lock; then
    echo 'FAIL fp depends on a network or TLS crate' >&2
    exit 1
fi
echo 'PASS fp has no network or TLS crate'

docker build -q --target test -f components/cli/Dockerfile . >/dev/null
echo 'PASS cargo test'
docker build -q -t "$id:local" -f components/cli/Dockerfile . >/dev/null
registry=${FP_TEST_REGISTRY_IMAGE:-}
if [[ -z "$registry" ]]; then
    registry=$id-registry:local
    docker build -q -t "$registry" -f components/registry/Dockerfile . >/dev/null
fi
mkdir "$work/bin" "$work/templates" "$work/deps"
docker create --name "$id-fp" "$id:local" >/dev/null
docker create --name "$id-registry" "$registry" >/dev/null
docker cp -q "$id-fp:/usr/local/bin/fp" "$work/bin/fp"
docker cp -q "$id-registry:/usr/local/bin/fp-registry" "$work/bin/fp-registry"

while read -r language commit; do
    tree=$work/templates/$language
    git init -q "$tree"
    git -C "$tree" fetch -q --depth=1 "$templates/plugin-template-$language" "$commit"
    git -C "$tree" -c advice.detachedHead=false checkout -q FETCH_HEAD
    [[ "$(git -C "$tree" rev-parse HEAD)" == "$commit" ]]
done <components/cli/tests/templates.txt
docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$PWD/components/cli/tests/requirements.lock:/requirements.lock:ro" \
    -v "$work/deps:/deps" "$python" python -m pip install -q --disable-pip-version-check --no-cache-dir \
    --only-binary :all: --require-hashes -r /requirements.lock --target /deps

docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges --user "$(id -u):$(id -g)" \
    --tmpfs /tmp:rw,nosuid,nodev,mode=1777 -e HOME=/tmp -e PYTHONPATH=/deps -e PYTHONDONTWRITEBYTECODE=1 \
    -v "$work/bin:/fp:ro" -v "$work/templates:/templates:ro" -v "$work/deps:/deps:ro" \
    -v "$PWD/components/cli/tests/cases.py:/cases.py:ro" -v "$PWD/contracts/fixtures:/fixtures:ro" \
    "$python" python /cases.py
