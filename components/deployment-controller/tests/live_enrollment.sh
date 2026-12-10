#!/usr/bin/env bash
# Sourced by live_automatic_compose.sh when FP_TEST_LIVE_ENROLLMENT=1 (PRD 0031 increment 3). Disposable fixture only.
# The controller enrolls the workload itself: no harness-made credential bundle, no harness-admitted readiness key,
# no Gateway workload entry and no locally present workload image.

# A workload intermediate CA under the synthetic installation CA, held only by the reconciler.
prepare_enrollment() {
    docker run --rm --network none -v "$root/state:/state" -v "$FP_SECRETS_DIR:/fixtures:ro" \
        --entrypoint sh "$postgres" -ec '
            umask 077; out=/state/workload-ca; mkdir -p "$out"
            openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$out/workload.key"
            openssl req -new -key "$out/workload.key" -subj "/CN=FuzzyPeanut Workload CA" -out "$out/request"
            printf "basicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\nextendedKeyUsage=serverAuth\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid\n" >"$out/extensions"
            openssl x509 -req -in "$out/request" -CA /fixtures/ca/cert -CAkey /fixtures/ca/key \
                -set_serial "0x$(openssl rand -hex 16)" -days 2 -extfile "$out/extensions" -out "$out/workload.crt" 2>/dev/null
            rm "$out/request" "$out/extensions"
            chown -R 999:999 "$out"'
    fixture enrollment-trust
    # Identity reads its trust bundle at startup.
    docker restart "$project-identity" >/dev/null
    mkdir -p "$root/workload-credentials"
    docker run --rm --network none -v "$root/workload-credentials:/credentials" --entrypoint sh "$postgres" \
        -ec 'chown 999:999 /credentials && chmod 750 /credentials'
    # Q5: the image reaches the engine only through the controller's load from the package store.
    docker image rm "$image" >/dev/null 2>&1 || true
    if docker image inspect "$image" >/dev/null 2>&1; then echo 'FAIL workload image still present'; return 1; fi
    fixture dynamic-workspace
    docker run -d --name "$project-workspace" --network "name=${project}_postgres,alias=workspace" \
        --network "$connected_network" -v "$root/blobs:/artifacts:ro" -e FP_FRONTEND_BLOBS=/artifacts \
        -v "$root/state/gateway-state:/state:ro" -v "$root/state/gateway-tls:/run/fp:ro" \
        -e FP_GATEWAY_CONFIG_FILE=/state/workspace.json -e FP_GATEWAY_LISTEN=0.0.0.0:8446 \
        "${FP_TEST_SHELL_IMAGE:-fuzzypeanut-shell:prd0004-native-install}" >/dev/null
    workspace_started=$(docker inspect --format '{{.State.StartedAt}}' "$project-workspace")
}

# Reconciler settings that turn enrollment and image loading on.
enrollment_options() {
    printf '%s\n' -e FP_WORKLOAD_CA_CERT_FILE=/state/workload-ca/workload.crt \
        -e FP_WORKLOAD_CA_KEY_FILE=/state/workload-ca/workload.key -e FP_WORKLOAD_TRUST_CA_FILE=/state/ca.crt \
        -e FP_WORKLOAD_AUTHORIZATION_ORIGIN=https://authorization:8445 \
        -e FP_IDENTITY_ORIGIN=https://identity:8444 -e FP_IDENTITY_CA_FILE=/state/ca.crt \
        -e FP_PACKAGE_BLOBS=/packages -v "$root/blobs:/packages:ro" \
        -v "$root/workload-credentials:$root/workload-credentials"
}

identity_sql() {
    compose exec -T postgres sh -ec '
        export PGUSER=postgres PGPASSWORD="$(cat /run/fp/admin-password)"
        psql --no-psqlrc -v ON_ERROR_STOP=1 -At -d fp_identity "$@"
    ' psql "$@"
}

# After activation: the bundle, the key admission and the image are the controller's own work.
verify_enrollment() {
    local principal=$1 bundle="$root/workload-credentials/$1"
    docker run --rm --network none -v "$root/workload-credentials:/credentials:ro" --entrypoint sh "$postgres" -ec '
        cd "/credentials/$1"
        test -f controller-enrollment
        for file in tls.crt tls.key gateway-ca.crt readiness.pk8 application.json; do test -f "$file"; done
        test "$(stat -c %u:%a tls.key)" = 999:640
        openssl verify -CAfile gateway-ca.crt -untrusted tls.crt tls.crt >/dev/null' sh "$principal"
    test "$(identity_sql -c "SELECT admitted_via||':'||array_to_string(scopes,',') FROM workload_key_state
        WHERE issuer='$principal' AND withdrawn_at IS NULL")" = 'controller:identity:workload-readiness'
    docker image inspect "$image" >/dev/null
    echo "PASS controller enrolled $bundle, admitted its readiness key and loaded the image from the package store"
}

# The Gateway routed to the new workload without a configuration entry or a restart.
verify_dynamic_route() {
    fixture dynamic-route "$workload_hash"
    native_install_browser workspace
    test "$(docker inspect --format '{{.State.StartedAt}} {{.RestartCount}}' "$project-workspace")" = "$workspace_started 0"
    echo 'PASS Gateway reached the enrolled workload through Registry resolution with no gateway.json entry or restart'
}

# Cleanup withdraws the controller's keys and deletes its bundle.
verify_unenrollment() {
    local principal=$1
    test ! -e "$root/workload-credentials/$principal"
    test "$(identity_sql -c "SELECT count(*) FROM workload_key_state WHERE issuer='$principal' AND withdrawn_at IS NULL")" = 0
    test "$(identity_sql -c "SELECT count(*) FROM workload_key_state WHERE issuer='$principal' AND admitted_via='controller'")" -ge 1
    echo 'PASS cleanup withdrew the enrolled readiness key, kept its tombstone and removed the bundle'
}
