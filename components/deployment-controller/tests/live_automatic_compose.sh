#!/usr/bin/env bash
# Disposable fixture only. Supply the digest-bound blobs and image from live_fixture.py.
set -euo pipefail
: "${FP_LIVE_BLOBS:?}" "${FP_LIVE_IMAGE_FILE:?}"
if [[ "${FP_TEST_LIVE_NATIVE_UNINSTALL:-0}" == 1 ]]; then
    [[ "${FP_TEST_LIVE_BROWSER:-0}" == 0 &&
       "${FP_TEST_LIVE_UNINSTALL:-0}" == 1 && "${FP_TEST_CONNECTED:-0}" == 1 &&
       "${FP_TEST_LIVE_READINESS:-0}" == 1 && "${FP_TEST_LIVE_INGRESS:-0}" == 1 && "${FP_TEST_DATA_RETENTION:-0}" == 1 ]]
fi
if [[ "${FP_TEST_LIVE_NATIVE_INSTALL:-0}" == 1 ]]; then
    [[ ( "${FP_TEST_K3S:-0}" == 0 || "${FP_TEST_LIVE_NATIVE_WATCH:-0}" == 1 ) &&
       "${FP_TEST_LIVE_READINESS:-0}" == 1 && "${FP_TEST_CONNECTED:-0}" == 1 &&
       "${FP_TEST_LIVE_BROWSER:-0}" == 0 && "${FP_TEST_LIVE_INGRESS:-0}" == 0 &&
       "${FP_TEST_LIVE_RELEASE_CHANGE:-0}" == 0 && "${FP_TEST_LIVE_NATIVE_UNINSTALL:-0}" == 0 ]]
fi
native_watch="${FP_TEST_LIVE_NATIVE_WATCH:-0}"
native_target=compose
if [[ "${FP_TEST_K3S:-0}" == 1 ]]; then native_target=kubernetes; fi
if [[ "$native_watch" == 1 ]]; then [[ "${FP_TEST_LIVE_NATIVE_INSTALL:-0}" == 1 ]]; fi
native_releases="${FP_TEST_LIVE_NATIVE_RELEASES:-0}"
if [[ "$native_releases" == 1 ]]; then [[ "$native_watch" == 1 ]]; fi
# PRD 0031 increment 3: the unattended controller enrolls the workload itself, on Compose or K3s. On Compose it also
# loads the workload image from the package store.
enrollment="${FP_TEST_LIVE_ENROLLMENT:-0}"
if [[ "$enrollment" == 1 ]]; then [[ "$native_watch" == 1 && "$native_releases" == 0 ]]; fi
root=$(mktemp -d /tmp/fp-auto-compose.XXXXXXXX)
project="fp-auto-$(basename "$root" | cut -d . -f 2 | tr '[:upper:]' '[:lower:]')"
registry="${FP_TEST_REGISTRY_IMAGE:-fuzzypeanut-registry:prd0003-executor}"
controller="${FP_TEST_CONTROLLER_IMAGE:-fuzzypeanut-deployment-controller:prd0003-executor}"
postgres=postgres@sha256:6ffe8a1f493d046f17c6ba72238347d9b9c63bf90d1dd385ecee394942eaf8bc
python=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
export FP_SECRETS_DIR="$root/secrets"
mkdir "$FP_SECRETS_DIR" "$root/state" "$root/blobs" "$root/bin"
if [[ "${FP_TEST_LIVE_BROWSER:-0}" == 1 || "${FP_TEST_LIVE_NATIVE_UNINSTALL:-0}" == 1 || "${FP_TEST_LIVE_NATIVE_INSTALL:-0}" == 1 ]]; then
    if [[ "${FP_TEST_LIVE_NATIVE_INSTALL:-0}" != 1 ]]; then
        [[ "${FP_TEST_CONNECTED:-0}" == 1 && "${FP_TEST_LIVE_READINESS:-0}" == 1 && "${FP_TEST_LIVE_INGRESS:-0}" == 1 ]]
    fi
    mkdir "$root/browser"
    docker run --rm --network none -v "$root/browser:/browser" --entrypoint sh "$postgres" -ec 'chmod 700 /browser && chown 999:999 /browser'
fi
chmod 755 "$root"

cp "$FP_LIVE_BLOBS/"* "$root/blobs/"
chmod 644 "$root/blobs/"*
cp "$FP_LIVE_IMAGE_FILE" "$root/image"
if [[ "${FP_TEST_LIVE_RELEASE_CHANGE:-0}" == 1 || "$native_releases" == 1 ]]; then
    : "${FP_LIVE_UPGRADE_BLOBS:?}" "${FP_LIVE_UPGRADE_IMAGE_FILE:?}"
    cp "$FP_LIVE_UPGRADE_BLOBS/"* "$root/blobs/"
    chmod 644 "$root/blobs/"*
    cp "$FP_LIVE_UPGRADE_IMAGE_FILE" "$root/upgrade-image"
fi
image=$(cat "$root/image")
compose() {
    docker compose -p "$project" -f components/deploy/compose.yaml -f components/deploy/tests/compose.test.yaml -f components/gateway/tests/compose.commit-time.yaml "$@"
}
owner=
image_container=
node=
connected_network=
services_network=
cleanup() {
    docker rm -f "$project-interrupted" >/dev/null 2>&1 || true
    docker rm -f "$project-browser" >/dev/null 2>&1 || true
    docker rm -f "$project-services" "$project-outsider" "$project-watcher" "$project-native-reconciler" "$project-native-activator" >/dev/null 2>&1 || true
    if [[ -n "$owner" ]]; then
        docker ps -aq --filter "label=fuzzypeanut.io/execution=$owner" |
            xargs -r docker rm -f >/dev/null
    elif [[ "$enrollment" == 1 && -n "$connected_network" ]]; then
        # A watcher may already have launched this fixture's workload when the
        # fence check fails, before the harness can compute the execution label.
        docker ps -aq --filter "network=$connected_network" --filter "label=fuzzypeanut.io/execution" |
            xargs -r docker rm -f >/dev/null
    fi
    if [[ -n "$node" ]]; then
        docker rm -fv "$node" >/dev/null || true
        docker network rm "$node" >/dev/null || true
    fi
    docker unpause "$project-registry" >/dev/null 2>&1 || true
    docker rm -f "$project-registry" "$project-identity" "$project-authorization" "$project-gateway" "$project-workspace" >/dev/null 2>&1 || true
    if [[ -n "$connected_network" ]]; then docker network rm "$connected_network" >/dev/null || true; fi
    if [[ -n "$services_network" ]]; then docker network rm "$services_network" >/dev/null || true; fi
    if [[ -n "$image_container" ]]; then docker rm "$image_container" >/dev/null || true; fi
    compose down --volumes >/dev/null 2>&1 || true
    docker run --rm --network none -v "$root:/fixture" --entrypoint sh "$postgres"         -ec 'find /fixture -mindepth 1 -delete'
    rmdir "$root"
}
trap cleanup EXIT
docker image inspect "$image" >/dev/null || docker pull "$image" >/dev/null
docker run --rm --network none -v "$FP_SECRETS_DIR:/fixtures"     -v "$PWD/components/deploy/tests:/tests:ro" --entrypoint sh "$postgres" /tests/make-fixtures.sh
docker run --rm --network none -v "$root/state:/state" -v "$root/blobs:/blobs" \
    --entrypoint sh "$postgres" -ec 'chown 999:999 /state /blobs'
compose up -d --wait postgres
compose exec -T postgres sh -ec 'export PGUSER=postgres PGPASSWORD="$(cat /run/fp/admin-password)"
    sh /etc/fp/provision-db.sh registry /fixture/first-migration /fixture/first-runtime >/dev/null'
if [[ "${FP_TEST_DATA_RETENTION:-0}" == 1 ]]; then
    compose exec -T postgres sh -ec '
        export PGUSER=postgres PGPASSWORD="$(cat /run/fp/admin-password)"
        sh /etc/fp/provision-db.sh lifecycle_app /fixture/second-migration /fixture/second-runtime >/dev/null
        export PGUSER=fp_lifecycle_app_migration PGPASSWORD="$(cat /fixture/second-migration)"
        psql -X -v ON_ERROR_STOP=1 -d fp_lifecycle_app             -c "CREATE TABLE retained_fixture (id bigint PRIMARY KEY); INSERT INTO retained_fixture VALUES (42)" >/dev/null
    '
fi
if [[ "${FP_TEST_LIVE_PURGE:-0}" == 1 ]]; then
    [[ "${FP_TEST_LIVE_UNINSTALL:-0}" == 1 && "${FP_TEST_DATA_RETENTION:-0}" == 1 ]]
    source components/deployment-controller/tests/live_purge.sh
    prepare_purge_fixture
fi
image_container=$(docker create --network none "$registry")
docker cp "$image_container:/usr/local/bin/fp-registry" "$root/bin/fp-registry"
fixture_network_options=()
fixture() {
    docker run --rm "${fixture_network_options[@]}" --network "${project}_postgres" --user 999:999 -e "FP_FIXTURE_OPERATION=${operation:-live-operation}" -e FP_TEST_LIVE_RELEASE_CHANGE -e FP_TEST_LIVE_BROWSER -e FP_TEST_K3S -e FP_TEST_LIVE_NATIVE_UNINSTALL -e FP_TEST_LIVE_PURGE -e FP_TEST_LIVE_NATIVE_INSTALL -e FP_TEST_LIVE_NATIVE_WATCH -e FP_TEST_LIVE_NATIVE_RELEASES -e FP_TEST_LIVE_ENROLLMENT -e FP_TEST_LIVE_SERVICES         -v "$root:/live" -v "$FP_SECRETS_DIR/client:/fixture:ro" -v "$PWD/contracts:/contracts:ro"         -v "$PWD/components/deployment-controller/tests:/tests:ro" -v "$PWD/components/gateway/tests:/gateway-tests:ro"         -v "$PWD/components/identity/tests/requirements.lock:/tmp/requirements.lock:ro"         -v "${FP_TEST_WHEELS:-/tmp/fp-auth-wheels}:/wheels:ro" "$python" sh -ec         'python -m pip install --no-index --find-links /wheels --require-hashes -r /tmp/requirements.lock --target /tmp/deps >/dev/null
         PYTHONPATH=/tmp/deps:/gateway-tests python -Bu /tests/live_fixture.py "$@"' fixture "$@"
}
fixture prepare
fixture controller
registry_packages=()
if [[ "${FP_TEST_LIVE_NATIVE_INSTALL:-0}" == 1 ]]; then
    registry_packages=(-v "$root/blobs:/packages:ro" -e FP_REGISTRY_PACKAGE_BLOBS=/packages -e FP_REGISTRY_PACKAGE_ARCH=amd64)
fi
if [[ "$native_watch" == 1 ]]; then registry_packages+=(-e "FP_REGISTRY_NATIVE_INSTALL_TARGET=$native_target"); fi
docker run -d --name "$project-registry" --network "${project}_postgres" --network-alias client \
    -v "$root/state:/state:ro" -v "$FP_SECRETS_DIR/client:/run/fp:ro" \
    -e FP_DATABASE_URL_FILE=/state/registry-url "${registry_packages[@]}" \
    "$registry" serve-handoff >/dev/null
screenshot_options=()
if [[ -n "${FP_LIFECYCLE_SCREENSHOTS_DIR:-}" ]]; then
    mkdir -p "$root/screenshots" "$FP_LIFECYCLE_SCREENSHOTS_DIR"
    docker run --rm --network none -v "$root/screenshots:/screenshots" --entrypoint chown "$postgres" 999:999 /screenshots
    screenshot_options=(-e FP_CAPTURE_LIFECYCLE=1 -v "$root/screenshots:/screenshots")
fi
native_install_browser() {
    docker run --rm --pull never --network "${project}_postgres" --user 999:999 -e HOME=/tmp "${screenshot_options[@]}" \
        -v "$root/browser:/browser" \
        -v "$PWD/components/deployment-controller/tests/browser_install.mjs:/fixture-test/browser_install.mjs:ro" \
        -v "$PWD/tools/installer/tests/withhold-errors.mjs:/withhold-errors.mjs:ro" -e NODE_OPTIONS=--import=/withhold-errors.mjs \
        --entrypoint node "${FP_TEST_BROWSER_IMAGE:-fuzzypeanut-shell-browser:prd0004-native-install}" browser_install.mjs "$1"
}
# Stops one of the two watchers in the middle of whatever it does, and lets it go on.
native_watcher() { # pause | resume NAME NAMESPACE
    local sandbox
    if [[ "$native_target" == kubernetes ]]; then
        sandbox=$(docker exec "$node" crictl pods --name "^$2$" --namespace "$3" -q)
        docker exec "$node" ctr -n k8s.io tasks "$1" "$(docker exec "$node" crictl ps --pod "$sandbox" -q)"
    elif [[ "$1" == pause ]]; then docker pause "$project-$2" >/dev/null
    else docker unpause "$project-$2" >/dev/null; fi
}
start_native_watch() {
    profile=connected
    if [[ "$native_target" == kubernetes ]]; then
        source components/deployment-controller/tests/live_automatic_kubernetes.sh
        source components/deployment-controller/tests/live_kube_readiness.sh
        if [[ "$enrollment" == 1 ]]; then
            source components/deployment-controller/tests/live_enrollment.sh
            source components/deployment-controller/tests/live_services.sh
            prepare_workload_ca
        fi
        prepare_kubernetes
        if [[ "$enrollment" == 1 ]]; then prepare_kube_enrollment; fi
        prepare_kube_activation_authority
        if [[ "$enrollment" == 1 ]]; then prepare_kube_services; fi
        start_kubernetes_reconcile native-reconciler watch-native-installs
        start_kube_activator native-activator "[watch-native-activation, kubernetes, org-live3]"
        kube -n fp-control wait --for=condition=Ready pod/native-reconciler --timeout=60s
        kube -n fuzzypeanut-system wait --for=condition=Ready pod/native-activator --timeout=60s
    else
        connected_network=$(docker network create --internal "$project-connected")
        mkdir -p "$root/workload-credentials"
        local credentials=(-v "$root/workload-credentials:$root/workload-credentials:ro")
        if [[ "$enrollment" == 1 ]]; then
            source components/deployment-controller/tests/live_enrollment.sh
            source components/deployment-controller/tests/live_services.sh
            prepare_services_network
            prepare_enrollment
            mapfile -t credentials < <(enrollment_options; services_options)
        fi
        local settings=(-v "$root/state:/state:ro" -e FP_REGISTRY_ORIGIN=https://client:8443
            -e FP_REGISTRY_CA_FILE=/state/ca.crt -e FP_CONTROLLER_ISSUER=controller -e FP_CONTROLLER_KEY_ID=key-1
            -e FP_CONTROLLER_PRIVATE_KEY_FILE=/state/controller.key)
        docker run -d --name "$project-native-reconciler" "${settings[@]}" --network "${project}_postgres" \
            --group-add "$(stat -c '%g' /var/run/docker.sock)" -v /var/run/docker.sock:/run/fp/docker.sock \
            -e "FP_CONNECTED_DOCKER_NETWORK=$connected_network" -e "FP_CONNECTED_CREDENTIAL_ROOT=$root/workload-credentials" \
            "${credentials[@]}" "$controller" watch-native-installs compose org-live3 >/dev/null
        docker run -d --name "$project-native-activator" "${settings[@]}" \
            --network "${project}_postgres" --network "$connected_network" \
            -e FP_IDENTITY_ORIGIN=https://identity:8444 -e FP_IDENTITY_CA_FILE=/state/ca.crt \
            -e FP_ACTIVATION_ISSUER=activator -e FP_ACTIVATION_KEY_ID=key-1 -e FP_ACTIVATION_PRIVATE_KEY_FILE=/state/activator.key \
            -e FP_CONNECTED_PROBE_CA_FILE=/state/ca.crt -e FP_CONNECTED_PROBE_IDENTITY_FILE=/state/activator-client.pem \
            "$controller" watch-native-activation compose org-live3 >/dev/null
    fi
    echo 'PASS protected reconciliation and activation watchers started before browser submission'
}

verify_native_workspace() {
    fixture native-install-workspace "https://fp-$workload_hash:8080"
    docker run -d --name "$project-workspace" --network "name=${project}_postgres,alias=workspace" \
        --network "$connected_network" -v "$root/blobs:/artifacts:ro" -e FP_FRONTEND_BLOBS=/artifacts \
        -v "$root/state/gateway-state:/state:ro" -v "$root/state/gateway-tls:/run/fp:ro" \
        -e FP_GATEWAY_CONFIG_FILE=/state/workspace.json -e FP_GATEWAY_LISTEN=0.0.0.0:8446 \
        "${FP_TEST_SHELL_IMAGE:-fuzzypeanut-shell:prd0004-native-install}" >/dev/null
    native_install_browser workspace
}

if [[ "${FP_TEST_LIVE_NATIVE_INSTALL:-0}" == 1 ]]; then
    source components/deployment-controller/tests/live_connected_readiness.sh
    prepare_readiness_authority
    prepare_ingress_authorities ""
    docker run -d --name "$project-gateway" --network "name=${project}_postgres,alias=gateway" \
        -v "$root/state/gateway-state:/state:ro" -v "$root/state/gateway-tls:/run/fp:ro" \
        -e FP_GATEWAY_CONFIG_FILE=/state/ingress.json -e FP_GATEWAY_LISTEN=0.0.0.0:8446 \
        "${FP_TEST_SHELL_IMAGE:-fuzzypeanut-shell:prd0004-native-install}" >/dev/null
    if [[ "$native_watch" == 1 ]]; then start_native_watch; fi
    if [[ "$enrollment" == 1 ]]; then
        source components/deployment-controller/tests/live_repair.sh
        activator pause
    fi
    fixture browser-session
    native_install_browser install
    fixture native-install-fence "$native_target"
    operation=$(jq -er .intent.requestId "$root/state/fence.json")
fi
fence=$(jq -r .fence "$root/state/fence.json")
owner=$(printf '%s' "org-live3/${operation:-live-operation}/$fence" | sha256sum | cut -c 1-32)
controller_run() {
    local command=$1
    shift
    docker run --rm "$@" "${connected_options[@]}" --network "${project}_postgres" --group-add "$(stat -c '%g' /var/run/docker.sock)"         -v /var/run/docker.sock:/run/fp/docker.sock         -v "$root/state:/state:ro" -v "$FP_SECRETS_DIR/client:/trust:ro"         -e FP_REGISTRY_ORIGIN=https://client:8443 -e FP_REGISTRY_CA_FILE=/trust/ca.crt         -e FP_CONTROLLER_ISSUER=controller -e FP_CONTROLLER_KEY_ID=key-1         -e FP_CONTROLLER_PRIVATE_KEY_FILE=/state/controller.key         "$controller" "$command" compose org-live3 "${operation:-live-operation}" "$fence"
}
if [[ "$native_watch" == 1 ]]; then
    connected_options=()
    native_watch_logs() {
        if [[ "$native_target" == kubernetes ]]; then kube -n fuzzypeanut-system logs native-activator 2>&1 || true
        else docker logs "$project-native-activator" 2>&1 || true; fi
    }
    activate_from_queue() {
        # principal stays global: the enrollment checks after activation name it.
        local expected=$1 logs count activated=0
        workload_hash=$(printf '%s' "$owner/api" | sha256sum | cut -c 1-32)
        if [[ "$native_target" == kubernetes ]]; then
            local pod="inspect-$expected"
            start_kubernetes_reconcile "$pod" inspect-handoff
            kube -n fp-control wait --for=jsonpath='{.status.phase}'=Succeeded "pod/$pod" --timeout=60s
            principal=$(kube -n fp-control logs "$pod" | jq -er '.workloadIdentities.api')
            if [[ "$enrollment" != 1 ]]; then
                mkdir -p "$root/workload-credentials/$principal"
                prepare_kube_readiness_secret "$principal"
            fi
        elif [[ "$enrollment" == 1 ]]; then
            principal=$(controller_run inspect-handoff | jq -er '.workloadIdentities.api')
        else
            principal=$(controller_run inspect-handoff | jq -er '.workloadIdentities.api')
            mkdir -p "$root/workload-credentials/$principal"
            make_readiness_credentials "$principal" "fp-$workload_hash"
        fi
        if [[ "$enrollment" != 1 ]]; then
            fixture admit-next-readiness "$principal"
            echo 'PASS harness projected only the bound workload credential and admitted its readiness key'
        fi
        for _ in $(seq 1 90); do
            logs=$(native_watch_logs)
            count=$(grep -Fc '"state":"activated"' <<<"$logs" || true)
            if (( count >= expected )); then activated=1; break; fi
            sleep 1
        done
        if [[ "$activated" != 1 ]]; then
            if [[ "$native_target" == kubernetes ]]; then
                kube -n fp-control logs native-reconciler | sort | uniq -c || true
                kube -n fp-workloads get deployments,services,networkpolicies -o yaml || true
                kube -n fp-workloads describe pods | tail -40 || true
                kube -n fp-workloads logs -l fuzzypeanut.io/workload --all-containers --tail 40 || true
            else docker logs "$project-native-reconciler" || true; fi
            printf '%s\n' "$logs"
            return 1
        fi
        fixture activated "$native_target"
    }
    wait_native_cleanup() {
        local removed=0 owned
        for _ in $(seq 1 90); do
            if [[ "$native_target" == kubernetes ]]; then
                owned=$(kube -n fp-workloads get deployments -l "fuzzypeanut.io/execution=$owner" -o name)
            else
                owned=$(docker ps -aq --filter "label=fuzzypeanut.io/execution=$owner")
            fi
            if [[ -z "$owned" ]] && fixture cleaned "$native_target" >"$root/native-cleaned" 2>&1; then removed=1; break; fi
            sleep 1
        done
        cat "$root/native-cleaned"
        test "$removed" = 1
    }
    release_from_browser() {
        native_install_browser "$1"
        fixture native-install-fence "$native_target"
        operation=$(jq -er .intent.requestId "$root/state/fence.json")
        fence=$(jq -er .fence "$root/state/fence.json")
        owner=$(printf '%s' "org-live3/$operation/$fence" | sha256sum | cut -c 1-32)
        activate_from_queue "$2"
    }
    if [[ "$enrollment" == 1 ]]; then late_answers_before_activation; fi
    activate_from_queue 1
    # Exercise the empty-queue proof even when the first read won the race.
    if [[ "$enrollment" == 1 ]]; then fixture native-install-fence "$native_target"; fi
    if [[ -n "${FP_LIFECYCLE_SCREENSHOTS_DIR:-}" ]]; then native_install_browser activation; fi
    if [[ "$enrollment" == 1 && "$native_target" == kubernetes ]]; then verify_kube_enrollment "$principal"
    elif [[ "$enrollment" == 1 ]]; then verify_enrollment "$principal"; verify_dynamic_route
    elif [[ "$native_target" == compose ]]; then verify_native_workspace; fi
    if [[ "$enrollment" == 1 ]]; then verify_services; fi
    if [[ "$native_releases" == 1 ]]; then
        release_from_browser upgrade 2
        release_from_browser rollback 3
        native_install_browser disable
        wait_native_cleanup
        release_from_browser enable 4
        echo "PASS unattended $native_target applied browser-approved upgrade, rollback and re-enablement"
    fi
    if [[ "$enrollment" == 1 ]]; then missing_workload_comes_back; fi
    # The approval is withdrawn while the reconciler stands still, and then the Registry is away: the reconciler leaves the
    # workload and its keys alone. Once the Registry is back it denies the fence, and both are removed.
    local_workload() {
        if [[ "$native_target" == kubernetes ]]; then
            kube -n fp-workloads get deployment "fp-$workload_hash" -o jsonpath='{.metadata.uid} {.metadata.deletionTimestamp}'
        else docker ps -q --filter "label=fuzzypeanut.io/execution=$owner"; fi
    }
    reconciler_logs() {
        if [[ "$native_target" == kubernetes ]]; then kube -n fp-control logs native-reconciler 2>&1
        else docker logs "$project-native-reconciler" 2>&1; fi
    }
    kept=$(local_workload)
    test -n "$kept"
    native_watcher pause native-reconciler fp-control
    native_install_browser disable
    docker pause "$project-registry" >/dev/null
    if [[ "$native_target" == kubernetes ]]; then
        if kubernetes_reconcile registry-away >"$root/away" 2>&1; then cat "$root/away"; exit 1; fi
    elif controller_run reconcile-connected >"$root/away" 2>&1; then cat "$root/away"; exit 1; fi
    grep -x HANDOFF_UNAVAILABLE "$root/away"
    refusals=$(reconciler_logs | grep -c HANDOFF_UNAVAILABLE || true)
    native_watcher resume native-reconciler fp-control
    for _ in $(seq 1 60); do
        (( $(reconciler_logs | grep -c HANDOFF_UNAVAILABLE || true) < refusals + 3 )) || break
        sleep 1
    done
    (( $(reconciler_logs | grep -c HANDOFF_UNAVAILABLE || true) >= refusals + 3 ))
    test "$(local_workload)" = "$kept"
    docker unpause "$project-registry" >/dev/null
    echo "PASS $native_target kept the workload while the Registry was away, also after its approval was withdrawn"
    wait_native_cleanup
    if [[ "$enrollment" == 1 ]]; then no_workload_returns; fi
    if [[ "$enrollment" == 1 && "$native_target" == kubernetes ]]; then verify_kube_unenrollment "$principal"
    elif [[ "$enrollment" == 1 ]]; then verify_unenrollment "$principal"; fi
    echo "PASS unattended $native_target controller deployed, activated and cleaned a browser-requested installation"
    if [[ -n "${FP_LIFECYCLE_SCREENSHOTS_DIR:-}" ]]; then
        cp "$root/screenshots/"*.png "$FP_LIFECYCLE_SCREENSHOTS_DIR/"
    fi
    exit 0
fi
profile=isolated
connected_options=()
sleep 1
if [[ "${FP_TEST_CONNECTED:-0}" == 1 ]]; then
    profile=connected
    connected_network=$(docker network create --internal "$project-connected")
    principal=$(controller_run inspect-handoff | jq -r '.workloadIdentities[]')
    credentials="$root/workload-credentials/$principal"
    mkdir -p "$credentials"
    if [[ "${FP_TEST_LIVE_READINESS:-0}" == 1 ]]; then
        source components/deployment-controller/tests/live_connected_readiness.sh
        workload_hash=$(printf '%s' "$owner/api" | sha256sum | cut -c 1-32)
        make_readiness_credentials "$principal" "fp-$workload_hash"
        if [[ "${FP_TEST_LIVE_NATIVE_INSTALL:-0}" == 1 ]]; then fixture admit-next-readiness "$principal"; fi
    else
        # Synthetic content proves scoped mounting. This artifact does not implement app readiness.
        for file in gateway-ca.crt tls.crt tls.key readiness.pk8; do
            printf 'Synthetic workload credential fixture\n' >"$credentials/$file"
        done
    fi
    connected_options=(-e "FP_CONNECTED_DOCKER_NETWORK=$connected_network"
                       -e "FP_CONNECTED_CREDENTIAL_ROOT=$root/workload-credentials"
                       -v "$root/workload-credentials:$root/workload-credentials:ro")
fi
reconcile() { controller_run "reconcile-$profile"; }
registry_sql() {
    compose exec -T postgres sh -ec '
        export PGUSER=postgres PGPASSWORD="$(cat /run/fp/admin-password)"
        psql --no-psqlrc -v ON_ERROR_STOP=1 -At -d fp_registry "$@"
    ' psql "$@"
}
hold_registry_journal() {
    local seconds=$1
    registry_sql -c "BEGIN; LOCK TABLE registry_journal IN ACCESS EXCLUSIVE MODE; SELECT pg_sleep($seconds); ROLLBACK;" >/dev/null &
    held=$!
    local locked=0
    for _ in $(seq 1 60); do
        if [[ "$(registry_sql -c "SELECT count(*) FROM pg_locks WHERE relation='registry_journal'::regclass AND mode='AccessExclusiveLock' AND granted")" == 1 ]]; then
            locked=1
            break
        fi
        sleep 0.05
    done
    test "$locked" = 1
}
if [[ "${FP_TEST_INTERRUPT:-0}" == 1 ]]; then
    hold_registry_journal 7
    controller_run "reconcile-$profile" -d --name "$project-interrupted" >/dev/null
    interrupted_object=
    for _ in $(seq 1 40); do
        interrupted_object=$(docker ps -q --filter "label=fuzzypeanut.io/execution=$owner")
        if [[ -n "$interrupted_object" ]]; then break; fi
        sleep 0.05
    done
    test -n "$interrupted_object"
    docker kill "$project-interrupted" >/dev/null
    wait "$held"
    test "$(registry_sql -c 'SELECT count(*) FROM registry_execution_observation')" = 0
    test "$(docker ps -q --filter "label=fuzzypeanut.io/execution=$owner")" = "$interrupted_object"
    reconcile
    test "$(docker ps -q --filter "label=fuzzypeanut.io/execution=$owner")" = "$interrupted_object"
    echo 'PASS controller killed after Docker start and before durable observation; restart adopted the exact workload'
fi

started=$(date +%s%N)
reconcile
elapsed=$(( ($(date +%s%N) - started) / 1000000 ))
echo "MEASURE Compose reconcile including controller startup: ${elapsed} ms"
object=$(docker ps -q --filter "label=fuzzypeanut.io/execution=$owner")
test -n "$object"
docker inspect --format '{{.Config.Image}} {{.HostConfig.NetworkMode}} {{json .Mounts}} {{json .HostConfig.PortBindings}}' "$object"
docker inspect "$object" | jq -e '.[0].HostConfig.LogConfig == {Type: "json-file", Config: {"max-size": "10m", "max-file": "3"}}'
if [[ "$profile" == connected ]]; then
    docker inspect "$object" | jq -e --arg id "$connected_network" --arg image "$image" '
      .[0] | .Config.Image == $image and (.HostConfig.PortBindings // {} | length == 0)
      and (.Mounts | length == 4 and all(.Type == "bind" and .RW == false))
      and (.NetworkSettings.Networks | length == 1 and all(.NetworkID == $id))'
    echo 'PASS fixed credential mounts and one internal bridge without host ports'
else
    test "$(docker inspect --format '{{.Config.Image}} {{.HostConfig.NetworkMode}} {{json .Mounts}}' "$object")" = "$image none []"
fi
docker stats --no-stream --format 'Compose workload memory {{.MemUsage}} CPU {{.CPUPerc}}' "$object"
reconcile &
one=$!
reconcile &
two=$!
wait "$one"
wait "$two"
test "$(docker ps -q --filter "label=fuzzypeanut.io/execution=$owner")" = "$object"
docker stop "$object" >/dev/null
reconcile
test "$(docker ps -q --filter "label=fuzzypeanut.io/execution=$owner")" = "$object"
echo 'PASS live execution on exact digest, concurrent replay and restart convergence'
controller_run "watch-$profile" -d --name "$project-watcher" >/dev/null
ready=0
for _ in $(seq 1 15); do
    if docker logs "$project-watcher" 2>/dev/null | grep -q '"state":"running"'; then ready=1; break; fi
    sleep 1
done
test "$ready" = 1
docker stats --no-stream --format 'Registry memory {{.MemUsage}} CPU {{.CPUPerc}}' "$project-registry"
docker stats --no-stream --format 'Watching controller memory {{.MemUsage}} CPU {{.CPUPerc}}' "$project-watcher"
docker kill "$project-watcher" >/dev/null
reconcile
test "$(docker ps -q --filter "label=fuzzypeanut.io/execution=$owner")" = "$object"
echo 'PASS restarted controller rediscovered the same running workload after SIGKILL'
docker pause "$project-registry" >/dev/null
if reconcile >"$root/unavailable" 2>&1; then cat "$root/unavailable"; exit 1; fi
grep -x HANDOFF_UNAVAILABLE "$root/unavailable"
test "$(docker ps -q --filter "label=fuzzypeanut.io/execution=$owner")" = "$object"
docker rm -f "$object" >/dev/null
if reconcile >"$root/unavailable" 2>&1; then cat "$root/unavailable"; exit 1; fi
test -z "$(docker ps -aq --filter "label=fuzzypeanut.io/execution=$owner")"
docker unpause "$project-registry" >/dev/null
reconcile
test -n "$(docker ps -q --filter "label=fuzzypeanut.io/execution=$owner")"
echo 'PASS an unavailable authority left the running workload alone, and no new one started without it'
if [[ "${FP_TEST_K3S:-0}" == 1 ]]; then
    source components/deployment-controller/tests/live_automatic_kubernetes.sh
    if [[ "${FP_TEST_LIVE_READINESS:-0}" == 1 ]]; then
        source components/deployment-controller/tests/live_kube_readiness.sh
    fi
    prepare_kubernetes
    verify_kubernetes_execution
fi
fixture submitted "${FP_TEST_K3S:-0}"
if [[ "${FP_TEST_LIVE_READINESS:-0}" == 1 ]]; then
    source components/deployment-controller/tests/live_browser.sh
    if [[ "${FP_TEST_LIVE_NATIVE_INSTALL:-0}" != 1 ]]; then prepare_readiness_authority; fi
    if [[ "${FP_TEST_K3S:-0}" == 1 ]]; then
        activate_kubernetes_readiness
        if [[ "${FP_TEST_LIVE_INGRESS:-0}" == 1 ]]; then
            verify_kubernetes_ingress
        fi
    else
        activate_compose_readiness
        if [[ "${FP_TEST_LIVE_NATIVE_INSTALL:-0}" == 1 ]]; then
            verify_native_workspace
        fi
        if [[ "${FP_TEST_LIVE_INGRESS:-0}" == 1 ]]; then
            verify_compose_ingress
        fi
    fi
fi
if [[ "${FP_TEST_LIVE_RELEASE_CHANGE:-0}" == 1 ]]; then
    [[ "$profile" == connected && "${FP_TEST_LIVE_READINESS:-0}" == 1 ]]
    for transition in upgrade rollback; do
        fixture "$transition"
        if reconcile >"$root/replaced" 2>&1; then cat "$root/replaced"; exit 1; fi
        grep -x HANDOFF_DENIED "$root/replaced"
        test -z "$(docker ps -aq --filter "label=fuzzypeanut.io/execution=$owner")"
        if [[ "${FP_TEST_K3S:-0}" == 1 ]]; then
            verify_kubernetes_withdrawal
        fi
        operation="live-$transition"
        fence=$(jq -r .fence "$root/state/$transition.json")
        owner=$(printf '%s' "org-live3/$operation/$fence" | sha256sum | cut -c 1-32)
        workload_hash=$(printf '%s' "$owner/api" | sha256sum | cut -c 1-32)
        if [[ "${FP_TEST_K3S:-0}" == 1 ]]; then
            start_kubernetes_reconcile "inspect-$transition" inspect-handoff
            kube -n fp-control wait --for=jsonpath='{.status.phase}'=Succeeded "pod/inspect-$transition" --timeout=60s
            principal=$(kube -n fp-control logs "inspect-$transition" | jq -r '.workloadIdentities[]')
            prepare_kube_readiness_secret "$principal"
            fixture admit-next-readiness "$principal"
            kubernetes_reconcile "execute-$transition"
            kube -n fp-workloads rollout status "deployment/fp-$workload_hash" --timeout=120s
            kubernetes_reconcile "observe-$transition"
            jq -r .intent.workloads.api "$root/state/$transition.json" >"$root/image"
            run_kube_activator
            kube -n fp-workloads get pod -l "fuzzypeanut.io/workload=fp-$workload_hash" -o json |
                jq -e --arg digest "$(sed 's/.*@//' "$root/image")" '.items | length == 1 and
                    (.[0].status.containerStatuses[0] | .ready and (.imageID | endswith($digest)))'
        else
            principal=$(controller_run inspect-handoff | jq -r '.workloadIdentities[]')
            make_readiness_credentials "$principal" "fp-$workload_hash"
            fixture admit-next-readiness "$principal"
            reconcile
            jq -r .intent.workloads.api "$root/state/$transition.json" >"$root/image"
            activate_compose_readiness
            live=$(docker ps -q --filter "label=fuzzypeanut.io/execution=$owner")
            test "$(docker inspect --format '{{.Config.Image}}' "$live")" = "$(cat "$root/image")"
        fi
        echo "PASS live signed $transition executed and activated its exact application image"
        docker run --rm --network none -v "$root/state:/state" --entrypoint sh "$postgres" \
            -ec 'cp "/state/$1.json" /state/fence.json' sh "$transition"
    done
fi
if [[ "${FP_TEST_TERMINAL:-0}" == 1 ]]; then
    fixture quarantine-compose
    for attempt in 1 2; do
        if reconcile >"$root/terminal-denied" 2>&1; then cat "$root/terminal-denied"; exit 1; fi
        grep -x HANDOFF_DENIED "$root/terminal-denied"
        test -z "$(docker ps -aq --filter "label=fuzzypeanut.io/execution=$owner")"
    done
    if [[ "${FP_TEST_K3S:-0}" == 1 ]]; then
        kube -n fp-workloads get deployment -o json | jq -e '.items | length == 1 and .[0].status.readyReplicas == 1'
    fi
    echo 'PASS terminal Compose observation prevented recreation while approval remained current'
fi
native_uninstall() {
    docker run --rm --pull never "${fixture_network_options[@]}" --network "${project}_postgres" \
        -v "$root/browser/session.json:/browser/session.json:ro" \
        -v "$PWD/components/deployment-controller/tests/browser_uninstall.mjs:/fixture-test/browser_uninstall.mjs:ro" \
        -v "$PWD/tools/installer/tests/withhold-errors.mjs:/withhold-errors.mjs:ro" -e NODE_OPTIONS=--import=/withhold-errors.mjs \
        --entrypoint node "${FP_TEST_BROWSER_IMAGE:-fuzzypeanut-shell-browser:prd0004-retained-uninstall}" browser_uninstall.mjs "$1"
}
browser_purge() {
    docker run --rm --pull never "${fixture_network_options[@]}" --network "${project}_postgres" \
        -v "$root/browser/session.json:/browser/session.json:ro" \
        -v "$PWD/components/deployment-controller/tests/browser_purge.mjs:/fixture-test/browser_purge.mjs:ro" \
        -v "$PWD/tools/installer/tests/withhold-errors.mjs:/withhold-errors.mjs:ro" -e NODE_OPTIONS=--import=/withhold-errors.mjs \
        --entrypoint node "${FP_TEST_BROWSER_IMAGE:-fuzzypeanut-shell-browser:prd0004-retained-uninstall}" browser_purge.mjs "$1"
}
fixture withdraw "${FP_TEST_K3S:-0}"
if [[ "${FP_TEST_LIVE_UNINSTALL:-0}" == 1 ]]; then
    uninstall_target=compose
    if [[ "${FP_TEST_K3S:-0}" == 1 ]]; then uninstall_target=kubernetes; fi
    if [[ "${FP_TEST_LIVE_NATIVE_UNINSTALL:-0}" == 1 ]]; then
        fixture browser-session
        native_uninstall pending
    else
        fixture uninstall-pending "$uninstall_target"
    fi
fi
if reconcile >"$root/denied" 2>&1; then cat "$root/denied"; exit 1; fi
grep -x HANDOFF_DENIED "$root/denied"
test -z "$(docker ps -aq --filter "label=fuzzypeanut.io/execution=$owner")"
echo 'PASS stale authority triggered exact owned workload cleanup'
if [[ "${FP_TEST_K3S:-0}" == 1 ]]; then verify_kubernetes_withdrawal; fi
fixture cleaned "${FP_TEST_K3S:-0}"
if [[ "${FP_TEST_LIVE_UNINSTALL:-0}" == 1 ]]; then
    if [[ "${FP_TEST_LIVE_NATIVE_UNINSTALL:-0}" == 1 ]]; then native_uninstall complete
    else fixture uninstall-complete "$uninstall_target"; fi
    if [[ "${FP_TEST_LIVE_PURGE:-0}" == 1 ]]; then
        if [[ "${FP_TEST_LIVE_NATIVE_UNINSTALL:-0}" == 1 ]]; then
            fixture purge-bind-browser
            fixture purge-deny-browser
            browser_purge deny
            fixture purge-allow-browser
            browser_purge confirm
            fixture purge-grant-browser
        else fixture purge-prepare; fi
        purge_worker deny
        fixture purge-release-hold
        purge_worker apply >"$root/purge-receipt"
        docker run --rm -i --network none --user 999:999 -v "$root/state:/state" --entrypoint sh "$postgres" \
            -ec 'cat >/state/purge-receipt.json' <"$root/purge-receipt"
        fixture purge-verified
        if [[ "${FP_TEST_LIVE_NATIVE_UNINSTALL:-0}" == 1 ]]; then browser_purge verify; fi
    fi
    fixture reapprove-after-uninstall
    fence=$(jq -r .fence "$root/state/reinstall.json")
    operation=live-reinstall
    owner=$(printf '%s' "org-live3/$operation/$fence" | sha256sum | cut -c 1-32)
    if [[ "$uninstall_target" == kubernetes ]]; then
        if [[ "$profile" == connected && "${FP_TEST_LIVE_READINESS:-0}" == 1 ]]; then
            workload_hash=$(printf '%s' "$owner/api" | sha256sum | cut -c 1-32)
            start_kubernetes_reconcile inspect-reinstall inspect-handoff
            kube -n fp-control wait --for=jsonpath='{.status.phase}'=Succeeded pod/inspect-reinstall --timeout=60s
            principal=$(kube -n fp-control logs inspect-reinstall | jq -r '.workloadIdentities[]')
            prepare_kube_readiness_secret "$principal"
        fi
        kubernetes_reconcile reinstall
        kube -n fp-workloads rollout status deployment -l "fuzzypeanut.io/execution=$owner" --timeout=120s
        kubernetes_reconcile reinstall-observed
        kube -n fp-workloads get pods -l "fuzzypeanut.io/workload" -o json |
            jq -e --arg digest "${image##*@}" '.items | length == 1 and
                (.[0].status.containerStatuses[0] | .ready and (.imageID | endswith($digest)))'
    else
        controller_run reconcile-isolated
        test -n "$(docker ps -q --filter "label=fuzzypeanut.io/execution=$owner")"
    fi
    echo 'PASS fresh fenced application execution after uninstall'
    if [[ "${FP_TEST_LIVE_PURGE:-0}" == 1 ]]; then fixture purge-fresh-scope; fi
fi
if [[ "${FP_TEST_DATA_RETENTION:-0}" == 1 ]]; then
    sentinel=$(compose exec -T postgres sh -ec '
        export PGUSER=fp_lifecycle_app_runtime PGPASSWORD="$(cat /fixture/second-runtime)"
        psql -X -v ON_ERROR_STOP=1 -At -d fp_lifecycle_app -c "SELECT id FROM retained_fixture"
    ')
    test "$sentinel" = 42
    echo 'PASS independent application database sentinel survived approval withdrawal and workload cleanup'
fi
