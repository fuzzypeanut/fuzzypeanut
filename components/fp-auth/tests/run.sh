#!/usr/bin/env bash
# Native fp_auth and Identity TLS conformance on a disposable PostgreSQL Compose project.
# Builds both services unless FP_TEST_FP_AUTH_IMAGE and FP_TEST_IDENTITY_IMAGE name prebuilt images.
set -euo pipefail
cd "$(dirname "$0")/../../.."
root=$(mktemp -d "${TMPDIR:-/tmp}/fp-auth-test.XXXXXXXX")
project="fp-auth-$(basename "$root" | cut -d . -f 2 | tr '[:upper:]' '[:lower:]')"
export FP_SECRETS_DIR="$root/secrets"
mkdir "$FP_SECRETS_DIR" "$root/bin" "$root/wheels"
postgres=postgres@sha256:64c8b0d31e4ab6ea665e8426ea406a94bf52de3c05b3a4a8bf713704eefa9328
python=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
built=()
compose() { docker compose -p "$project" -f components/deploy/compose.yaml -f components/deploy/tests/compose.test.yaml "$@"; }
cleanup() {
    docker rm -f "$project-conformance" >/dev/null 2>&1 || true
    compose down --volumes >/dev/null 2>&1 || true
    if ((${#built[@]})); then docker image rm "${built[@]}" >/dev/null 2>&1 || true; fi
    docker run --rm --network none -v "$root:/fixture" --entrypoint sh "$postgres" -ec 'find /fixture -mindepth 1 -delete'
    rmdir "$root"
}
trap cleanup EXIT

image() {
    local component=$1 supplied=$2
    if [[ -n "$supplied" ]]; then echo "$supplied"; return; fi
    local tag="$project-$component:test"
    # A disposable Dockerfile copy bounds build parallelism without changing the release build.
    awk -v jobs="${CARGO_BUILD_JOBS:-4}" '{print} /^FROM .* AS .*$/ {print "ENV CARGO_BUILD_JOBS=" jobs}' \
        "components/$component/Dockerfile" >"$root/$component.Dockerfile"
    docker build -q -f "$root/$component.Dockerfile" -t "$tag" "components/$component" >/dev/null
    echo "$tag"
}
auth=$(image fp-auth "${FP_TEST_FP_AUTH_IMAGE:-}")
[[ -n "${FP_TEST_FP_AUTH_IMAGE:-}" ]] || built+=("$auth")
identity=$(image identity "${FP_TEST_IDENTITY_IMAGE:-}")
[[ -n "${FP_TEST_IDENTITY_IMAGE:-}" ]] || built+=("$identity")
for pair in "$auth:fp-auth" "$identity:fp-identity"; do
    cid=$(docker create --network none "${pair%:*}")
    docker cp "$cid:/usr/local/bin/${pair##*:}" "$root/bin/"
    docker rm "$cid" >/dev/null
done

# Hash-locked fixture wheels are fetched with egress, then installed offline on the private network.
if [[ -n "${FP_TEST_WHEELS:-}" ]]; then
    wheels=$FP_TEST_WHEELS
else
    wheels="$root/wheels"
    docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$PWD/components/fp-auth/tests:/tests:ro" -v "$wheels:/wheels" \
        "$python" python -m pip download --disable-pip-version-check --no-cache-dir --only-binary=:all: \
        --require-hashes -r /tests/rust-requirements.lock --dest /wheels >/dev/null
fi

docker run --rm --network none -v "$FP_SECRETS_DIR:/fixtures" -v "$PWD/components/deploy/tests:/tests:ro" \
    --entrypoint sh "$postgres" /tests/make-fixtures.sh
compose up -d --wait postgres
compose exec -T postgres sh -ec 'export PGUSER=postgres PGPASSWORD="$(cat /run/fp/admin-password)"
    sh /etc/fp/provision-db.sh identity /fixture/first-migration /fixture/first-runtime >/dev/null
    sh /etc/fp/provision-db.sh fp_auth /fixture/first-migration /fixture/first-runtime >/dev/null'
docker run --rm --name "$project-conformance" --network "${project}_postgres" --user 999:999 -e HOME=/tmp \
    -e FP_TEST_PASSKEYS=1 -e FP_TEST_REPLACE_AUTHENTICATOR=1 -e FP_TEST_ACCOUNT_RECOVERY=1 -e FP_TEST_ADMIN_RESET=1 \
    -v "$root/bin:/app:ro" -v "$FP_SECRETS_DIR/client:/fixture:ro" -v "$FP_SECRETS_DIR/client:/run/fp:ro" \
    -v "$PWD/components/fp-auth/tests:/tests:ro" -v "$wheels:/wheels:ro" "$python" sh -ec '
      python -m pip install --disable-pip-version-check --no-cache-dir --no-index --find-links /wheels \
        --require-hashes -r /tests/rust-requirements.lock --target /tmp/deps >/dev/null
      PYTHONPATH=/tmp/deps python -Bu /tests/rust-conformance.py'
