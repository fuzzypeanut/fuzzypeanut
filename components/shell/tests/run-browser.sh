#!/usr/bin/env bash
set -euo pipefail
source tools/installer/components.sh
provider=$(component_source fp-auth)
root=$(mktemp -d /tmp/fp-shell-browser.XXXXXXXX)
project="fp-shell-$(basename "$root" | cut -d . -f 2 | tr '[:upper:]' '[:lower:]')"
export FP_SECRETS_DIR="$root/secrets"
mkdir "$FP_SECRETS_DIR" "$root/bin" "$root/dist" "$root/ready"
postgres=postgres@sha256:6ffe8a1f493d046f17c6ba72238347d9b9c63bf90d1dd385ecee394942eaf8bc
python=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
headless=${FP_TEST_BROWSER_IMAGE:-fuzzypeanut-shell-browser:prd0004}
shell_image="${FP_TEST_SHELL_IMAGE:-fuzzypeanut-shell:prd0004}"
service="$project-authorities"
dex="$project-dex"
browser="$project-browser"
k3s=
oidc="${FP_TEST_OIDC_IMAGE:-fuzzypeanut-oidc-wrapper:retention}"
# FP_TEST_COMPOSE_OVERRIDE: an extra Compose file, such as explicit subnets on a host whose address pools are exhausted.
compose() { docker compose -p "$project" -f components/deploy/compose.yaml -f components/deploy/tests/compose.test.yaml ${FP_TEST_COMPOSE_OVERRIDE:+-f "$FP_TEST_COMPOSE_OVERRIDE"} "$@"; }
cleanup() {
    if [[ -n "$k3s" ]]; then
        docker rm -fv "$k3s-forward" "$k3s" >/dev/null 2>&1 || true
        docker network rm "$k3s" >/dev/null 2>&1 || true
    fi
    docker rm -f "$service" "$dex" "$browser" >/dev/null 2>&1 || true
    compose down --volumes >/dev/null 2>&1 || true
    docker run --rm --network none -v "$root:/fixture" --entrypoint sh "$postgres" -ec 'find /fixture -mindepth 1 -delete'
    rmdir "$root"
}
trap cleanup EXIT
# The caller's time limit ends the script this way.
trap 'echo "The run was stopped" >&2; docker logs "$service" || true; docker logs "$dex" || true; exit 143' TERM
for name in auth identity authorization registry gateway oidc-wrapper audit; do
    case "$name" in
      auth) image=${FP_TEST_AUTH_IMAGE:-fuzzypeanut-fp-auth:retention} ;;
      identity) image=${FP_TEST_IDENTITY_IMAGE:-fuzzypeanut-identity:prd0004} ;;
      authorization) image=${FP_TEST_AUTHORIZATION_IMAGE:-fuzzypeanut-authorization:prd0004} ;;
      registry) image=${FP_TEST_REGISTRY_IMAGE:-fuzzypeanut-registry:prd0004} ;;
      gateway) image="$shell_image" ;;
      oidc-wrapper) image="$oidc" ;;
      audit) image=${FP_TEST_AUDIT_IMAGE:-fuzzypeanut-audit:retention} ;;
    esac
    cid=$(docker create --pull never --network none "$image")
    docker cp "$cid:/usr/local/bin/fp-$name" "$root/bin/"
    if [[ "$name" == gateway ]]; then
        docker cp "$cid:/usr/share/fuzzypeanut/shell/." "$root/dist/"
        if [[ -n "${FP_TEST_GATEWAY_QEMU:-}" ]]; then
            mv "$root/bin/fp-gateway" "$root/bin/emulated-gateway"
            install -m 0555 "$FP_TEST_GATEWAY_QEMU" "$root/bin/qemu-aarch64"
            cat >"$root/bin/fp-gateway" <<'WRAPPER'
#!/bin/sh
exec /app/qemu-aarch64 /app/emulated-gateway "$@"
WRAPPER
            chmod 0555 "$root/bin/fp-gateway"
        fi
    fi
    docker rm "$cid" >/dev/null
done
docker run --rm --network none -v "$FP_SECRETS_DIR:/fixtures" -v "$PWD/components/deploy/tests:/tests:ro"     --entrypoint sh "$postgres" /tests/make-fixtures.sh
docker run --rm --network none -v "$root/ready:/ready" --entrypoint chown "$postgres" 999:999 /ready
sed 's@https://localhost:8443/api/v1/auth/oidc/callback@https://localhost:8446/api/v1/auth/oidc/callback@' \
    components/oidc-wrapper/tests/dex.yaml > "$root/dex.yaml"
if [[ "${FP_TEST_OIDC_PROFILE_CATALOG:-0}" == 1 ]]; then
    # Only the first client (fp-conformance) becomes confidential; the second adapter's client stays public.
    sed -i '0,/public: true/s//secret: fixture-profile-credential/' "$root/dex.yaml"
fi
compose up -d --wait postgres
docker run -d --name "$dex" --network "${project}_postgres" --network-alias fp-client --read-only --user 999:999 \
    --tmpfs /tmp -v "$root/dex.yaml:/etc/dex/fixture.yaml:ro" -v "$FP_SECRETS_DIR/client:/fixture:ro" \
    ghcr.io/dexidp/dex@sha256:5d0656fce7d453c0e3b2706abf40c0d0ce5b371fb0b73b3cf714d05f35fa5f86 \
    dex serve /etc/dex/fixture.yaml >/dev/null
dex_address=$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$dex")
compose exec -T postgres sh -ec 'export PGUSER=postgres PGPASSWORD="$(cat /run/fp/admin-password)"
    sh /etc/fp/provision-db.sh identity /fixture/first-migration /fixture/first-runtime >/dev/null
    sh /etc/fp/provision-db.sh fp_auth /fixture/first-migration /fixture/first-runtime >/dev/null
    sh /etc/fp/provision-db.sh authorization /fixture/second-migration /fixture/second-runtime >/dev/null
    sh /etc/fp/provision-db.sh registry /fixture/third-migration /fixture/third-runtime >/dev/null
    sh /etc/fp/provision-db.sh oidc_wrapper /fixture/first-migration /fixture/first-runtime >/dev/null
    sh /etc/fp/provision-db.sh oidc_secondary /fixture/first-migration /fixture/first-runtime >/dev/null
    sh /etc/fp/provision-db.sh audit /fixture/second-migration /fixture/second-runtime >/dev/null'
admission_fixture=()
if [[ "${FP_TEST_PLUGIN_ADMISSION:-0}" == 1 ]]; then
    [[ "${FP_TEST_PLUGIN_DISABLE:-0}" == 1 ]]
    fixture_image=fuzzypeanut/prd0003-app-readiness:ingress
    mkdir "$root/oci"
    docker image inspect "$fixture_image" --format '{{index .RepoDigests 0}}' >"$root/oci/image"
    docker save "$fixture_image" | docker run --rm -i --network none -v "$root/oci:/oci" --entrypoint tar "$postgres" -x -C /oci blobs/sha256
    admission_fixture=(-v "$root/oci:/admission-oci:ro")
fi
docker run -d "${admission_fixture[@]}" --name "$service" --network "${project}_postgres" --user 999:999     -e FP_TEST_PUBLIC_STYLING -e FP_TEST_SHELL=1 -e FP_TEST_ADMIN_SHELL -e FP_TEST_ACCOUNT_ADMIN -e FP_TEST_ENROLLMENT -e FP_TEST_BOOTSTRAP_ENROLLMENT -e FP_TEST_APPLICATION_ACCESS -e FP_TEST_CHANGE_PASSWORD -e FP_TEST_PROTECTED_ROLES -e FP_TEST_PROVIDER_POLICY -e FP_TEST_PROVIDER_ACTIVATION -e FP_TEST_OIDC_PROFILE_CATALOG -e FP_TEST_PROVIDER_LINK -e FP_TEST_PROVIDER_MIGRATION -e FP_TEST_FEDERATED_ENROLLMENT -e FP_TEST_PLUGIN_DISABLE -e FP_TEST_SETTINGS_DECLARATIONS -e FP_TEST_PLUGIN_ADMISSION -e FP_TEST_PLUGIN_UNINSTALL -e FP_TEST_REMOVE_PASSKEYS -e FP_TEST_INDIVIDUAL_PASSKEY -e FP_TEST_ROTATE_RECOVERY -e FP_TEST_APP_NAVIGATION -e FP_TEST_CONTEXTUAL_ACTIONS -e FP_TEST_OPTIONAL_BINDINGS -e FP_TEST_GROUP_REMOVAL -e FP_TEST_GROUP_MEMBERSHIP -e FP_TEST_SERVER_SETTINGS -e FP_TEST_ORGANIZATION_PROFILE -e FP_TEST_ORGANIZATION_MEMBERS -e FP_TEST_ORGANIZATION_ADD -e FP_TEST_ADMIN_K3S -e FP_TEST_WORKSPACE_K3S -e FP_TEST_SOURCE_TRUST -e FP_TEST_PROVIDER_SWITCH -e FP_TEST_SOURCE_INSTALL -e FP_TEST_SLOW_PROVIDER -e FP_OIDC_APPROVED_IP="$dex_address" -e FP_TEST_BROWSER_ORIGIN=https://localhost:8446     -v "$root/bin:/app:ro" -v "$root/dist:/shell-dist:ro" -v "$root/ready:/fixture-ready"     -v "$FP_SECRETS_DIR/client:/fixture:ro" -v "$FP_SECRETS_DIR/client:/run/fp:ro"     -v "$PWD/contracts:/contracts:ro" -v "$provider/tests:/auth-tests:ro" -v "$PWD/components/shell/tests:/shell-tests:ro"     -v "${FP_TEST_WHEELS:-/tmp/fp-auth-wheels}:/wheels:ro" "$python" sh -ec '
      python -m pip install --no-index --find-links /wheels --require-hashes -r /auth-tests/rust-requirements.lock --target /tmp/deps >/dev/null
      PYTHONPATH=/tmp/deps:/shell-tests python -Bu /auth-tests/rust-conformance.py' >/dev/null
for _ in $(seq 1 30); do
    if [[ -f "$root/ready/credentials.json" ]]; then break; fi
    if [[ "$(docker inspect --format '{{.State.Running}}' "$service")" != true ]]; then docker logs "$service"; docker logs "$dex"; exit 1; fi
    sleep 1
done
test -f "$root/ready/credentials.json"
browser_network="container:$service"
if [[ "${FP_TEST_ADMIN_K3S:-0}" == 1 || "${FP_TEST_WORKSPACE_K3S:-0}" == 1 ]]; then
    source components/shell/tests/run-k3s-admin.sh
    run_k3s_admin
fi
browser_options=()
browser_command=()
if [[ "${FP_TEST_APP_NAVIGATION:-0}" == 1 ]]; then
    browser_options=(--entrypoint node -v "$PWD/components/shell/tests/navigation-live.mjs:/fixture-test/navigation-live.mjs:ro")
    browser_command=(/fixture-test/navigation-live.mjs)
fi
if [[ "${FP_TEST_CONTEXTUAL_ACTIONS:-0}" == 1 ]]; then
    browser_options=(--entrypoint node -v "$PWD/components/shell/tests/contextual-actions-live.mjs:/fixture-test/contextual-actions-live.mjs:ro")
    browser_command=(/fixture-test/contextual-actions-live.mjs)
fi
if [[ "${FP_TEST_SOURCE_TRUST:-0}" == 1 ]]; then
    [[ "${FP_TEST_ADMIN_SHELL:-0}" == 1 ]]
    browser_options=(--entrypoint node -v "$PWD/components/shell/tests/sources-trust.mjs:/fixture-test/sources-trust.mjs:ro")
    browser_command=(/fixture-test/sources-trust.mjs)
fi
if [[ "${FP_TEST_PROVIDER_SWITCH:-0}" == 1 ]]; then
    # PRD 0054. The activations are the harness's test adapter, not the deployment controller.
    [[ "${FP_TEST_ADMIN_SHELL:-0}" == 1 ]]
    browser_options=(--entrypoint node -v "$PWD/components/shell/tests/provider-switch.mjs:/fixture-test/provider-switch.mjs:ro")
    browser_command=(/fixture-test/provider-switch.mjs)
fi
if [[ "${FP_TEST_SOURCE_INSTALL:-0}" == 1 ]]; then
    # PRD 0031 increment 6; the activation is the harness's test adapter, not the deployment controller.
    [[ "${FP_TEST_ADMIN_SHELL:-0}" == 1 ]]
    browser_options=(--entrypoint node -v "$PWD/components/shell/tests/source-install.mjs:/fixture-test/source-install.mjs:ro")
    browser_command=(/fixture-test/source-install.mjs)
fi
if [[ "${FP_TEST_SLOW_PROVIDER:-0}" == 1 ]]; then
    # Needs the provider modes that link an account. The delay sits between the adapter and Dex.
    [[ "${FP_TEST_ADMIN_SHELL:-0}" == 1 && "${FP_TEST_PROVIDER_LINK:-0}" == 1 && "${FP_TEST_ADMIN_K3S:-0}" == 0 ]]
    browser_options=(--entrypoint node -v "$PWD/components/shell/tests/slow-provider.mjs:/fixture-test/slow-provider.mjs:ro")
    browser_command=(/fixture-test/slow-provider.mjs)
fi
# A page request can wait forever. No mode needs more than half of this time.
timeout -k 10 "${FP_TEST_BROWSER_SECONDS:-300}" docker run --rm --name "$browser" --pull never --network "$browser_network" "${browser_options[@]}" \
    -e FP_TEST_SCREENSHOTS -e FP_TEST_PUBLIC_STYLING -e FP_TEST_APPEARANCE -e FP_TEST_ADMIN_SHELL -e FP_TEST_ACCOUNT_ADMIN -e FP_TEST_ENROLLMENT -e FP_TEST_BOOTSTRAP_ENROLLMENT -e FP_TEST_APPLICATION_ACCESS -e FP_TEST_CHANGE_PASSWORD -e FP_TEST_PROTECTED_ROLES -e FP_TEST_PROVIDER_POLICY -e FP_TEST_PROVIDER_ACTIVATION -e FP_TEST_OIDC_PROFILE_CATALOG -e FP_TEST_PROVIDER_LINK -e FP_TEST_PROVIDER_MIGRATION -e FP_TEST_FEDERATED_ENROLLMENT -e FP_TEST_PLUGIN_DISABLE -e FP_TEST_SETTINGS_DECLARATIONS -e FP_TEST_PLUGIN_ADMISSION -e FP_TEST_PLUGIN_UNINSTALL -e FP_TEST_REMOVE_PASSKEYS -e FP_TEST_INDIVIDUAL_PASSKEY -e FP_TEST_ROTATE_RECOVERY -e FP_TEST_APP_NAVIGATION -e FP_TEST_CONTEXTUAL_ACTIONS -e FP_TEST_OPTIONAL_BINDINGS -e FP_TEST_GROUP_REMOVAL -e FP_TEST_GROUP_MEMBERSHIP -e FP_TEST_SERVER_SETTINGS -e FP_TEST_ORGANIZATION_PROFILE -e FP_TEST_ORGANIZATION_MEMBERS -e FP_TEST_ORGANIZATION_ADD -e FP_TEST_SOURCE_TRUST -e FP_TEST_PROVIDER_SWITCH -e FP_TEST_SOURCE_INSTALL -e FP_TEST_SLOW_PROVIDER -v "$root/ready:/fixture-ready" \
    -v "$PWD/tools/installer/tests/withhold-errors.mjs:/withhold-errors.mjs:ro" -e NODE_OPTIONS=--import=/withhold-errors.mjs "$headless" "${browser_command[@]}" ||
    { status=$?; echo "The browser tests ended with status $status (124 or 137: out of time)" >&2; [[ -z "$k3s" ]] || k3s_browser_records; docker logs "$service"; docker logs "$dex"; exit "$status"; }
docker run --rm --network none --user 999:999 -v "$root/ready:/ready" --entrypoint touch "$postgres" /ready/done
timeout 60 docker wait "$service" | grep -x 0 || { echo "The services did not end well" >&2; docker logs "$service"; exit 1; }
docker logs "$service"
if [[ "${FP_TEST_CONTEXTUAL_ACTIONS:-0}" == 1 ]]; then
    # PRD 0042 CA-5: no action value reached a service log (the fixture's values all carry this marker).
    if docker logs "$service" 2>&1 | grep -F ca5-marker; then echo 'An action value reached a service log' >&2; exit 1; fi
    echo 'PASS no contextual action value appears in the Gateway, Registry, Authorization or Identity logs'
fi

if [[ -n "${FP_TEST_SCREENSHOTS_DIR:-}" ]]; then
    mkdir -p "$FP_TEST_SCREENSHOTS_DIR"
    cp "$root/ready/"*.png "$FP_TEST_SCREENSHOTS_DIR/"
fi
