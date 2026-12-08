#!/usr/bin/env bash
# Sourced by the disposable connected deployment test.
make_readiness_credentials() {
    local principal=$1 dns=$2
    docker run --rm --network none -v "$root/state:/state" -v "$root/workload-credentials:/credentials" \
        -v "$FP_SECRETS_DIR:/fixtures:ro" \
        -v "$PWD/components/deployment-controller/tests/make-readiness-credentials.sh:/make:ro" \
        --entrypoint sh "$postgres" /make workload "$dns" "${principal#fp.workload.}" "/credentials/$principal"
}

prepare_readiness_authority() {
    docker run --rm --network none -v "$root/state:/state" -v "$FP_SECRETS_DIR:/fixtures:ro" \
        -v "$PWD/components/deployment-controller/tests/make-readiness-credentials.sh:/make:ro" \
        --entrypoint sh "$postgres" /make authority identity identity /state/identity-tls
    compose exec -T postgres sh -ec 'export PGUSER=postgres PGPASSWORD="$(cat /run/fp/admin-password)"
        sh /etc/fp/provision-db.sh identity /fixture/third-migration /fixture/third-runtime >/dev/null'
    local identity="${FP_TEST_IDENTITY_IMAGE:-fuzzypeanut-identity:prd0003-readiness}" id
    id=$(docker create --network none "$identity")
    docker cp "$id:/usr/local/bin/fp-identity" "$root/bin/fp-identity"
    docker rm "$id" >/dev/null
    fixture identity
    docker run --rm --network none --user 999:999 -v "$root/state:/state" \
        -v "$FP_SECRETS_DIR/client:/trust:ro" --entrypoint sh "$postgres" \
        -ec 'umask 077; cat /trust/tls.crt /trust/tls.key >/state/activator-client.pem; cp /trust/ca.crt /state/ca.crt'
    docker run -d --name "$project-identity" --network "${project}_postgres" --network-alias identity \
        -v "$root/state:/state:ro" -v "$root/state/identity-tls:/run/fp:ro" \
        -e FP_DATABASE_URL_FILE=/state/identity-url -e FP_WORKLOAD_TRUST_FILE=/state/identity-trust.json \
        -e FP_IDENTITY_LISTEN=0.0.0.0:8444 "$identity" >/dev/null
}

activate_compose_readiness() {
    local status
    for _ in $(seq 1 15); do
        status=$(docker run --rm --network "${project}_postgres" --network "$connected_network" \
            -v "$root/state:/state:ro" \
            -e FP_CONTROLLER_ISSUER=controller -e FP_CONTROLLER_KEY_ID=key-1 \
            -e FP_CONTROLLER_PRIVATE_KEY_FILE=/state/controller.key \
            -e FP_ACTIVATION_ISSUER=activator -e FP_ACTIVATION_KEY_ID=key-1 \
            -e FP_ACTIVATION_PRIVATE_KEY_FILE=/state/activator.key \
            -e FP_REGISTRY_ORIGIN=https://client:8443 -e FP_REGISTRY_CA_FILE=/state/ca.crt \
            -e FP_IDENTITY_ORIGIN=https://identity:8444 -e FP_IDENTITY_CA_FILE=/state/ca.crt \
            -e FP_CONNECTED_PROBE_CA_FILE=/state/ca.crt -e FP_CONNECTED_PROBE_IDENTITY_FILE=/state/activator-client.pem \
            "$controller" activate-connected compose org-live3 "${operation:-live-operation}" "$fence" 2>&1) && {
                printf '%s\n' "$status"
                fixture activated compose
                return 0
            }
        sleep .2
    done
    printf '%s\n' "$status" >&2
    return 1
}

prepare_ingress_authorities() {
    local workload_origin=$1 name id
    local identity="${FP_TEST_IDENTITY_IMAGE:-fuzzypeanut-identity:prd0003-readiness}"
    local authorization="${FP_TEST_AUTHORIZATION_IMAGE:-fuzzypeanut-authorization:prd0003-readiness-fixture}"
    for name in gateway authorization; do
        docker run --rm --network none -v "$root/state:/state" -v "$FP_SECRETS_DIR:/fixtures:ro" \
            -v "$PWD/components/deployment-controller/tests/make-readiness-credentials.sh:/make:ro" \
            --entrypoint sh "$postgres" /make authority "$name" "$name" "/state/$name-tls"
    done
    compose exec -T postgres sh -ec 'export PGUSER=postgres PGPASSWORD="$(cat /run/fp/admin-password)"
        sh /etc/fp/provision-db.sh authorization /fixture/second-migration /fixture/second-runtime >/dev/null'
    id=$(docker create --pull never --network none "$authorization")
    docker cp "$id:/usr/local/bin/fp-authorization" "$root/bin/fp-authorization"
    docker rm "$id" >/dev/null
    fixture seed-ingress "$workload_origin"
    docker rm -f "$project-identity" >/dev/null
    docker run -d --name "$project-identity" --network "${project}_postgres" --network-alias identity \
        -v "$root/state:/state:ro" -v "$root/state/identity-tls:/run/fp:ro" \
        -e FP_DATABASE_URL_FILE=/state/identity-url -e FP_WORKLOAD_TRUST_FILE=/state/identity-trust.json \
        -e FP_IDENTITY_LISTEN=0.0.0.0:8444 -e FP_DELEGATION_ISSUER=ingress-delegation \
        -e FP_DELEGATION_KEY_FILE=/state/ingress-delegation.pem "$identity" >/dev/null
    docker run -d --name "$project-authorization" --network "${project}_postgres" --network-alias authorization \
        -v "$root/state:/state:ro" -v "$root/state/authorization-tls:/run/fp:ro" \
        -e FP_DATABASE_URL_FILE=/state/authorization-url -e FP_WORKLOAD_TRUST_FILE=/state/ingress-authority-trust.json \
        -e FP_INSTALLATION_CEILING_FILE=/state/ingress-ceiling.json -e FP_AUTHORIZATION_LISTEN=0.0.0.0:8445 \
        "$authorization" >/dev/null
}

verify_compose_ingress() {
    prepare_ingress_authorities "https://fp-$workload_hash:8080"
    local image_ref=fuzzypeanut-gateway:prd0003-secured
    local browser_options=()
    if [[ "${FP_TEST_LIVE_BROWSER:-0}" == 1 || "${FP_TEST_LIVE_NATIVE_UNINSTALL:-0}" == 1 ]]; then
        image_ref=${FP_TEST_SHELL_IMAGE:-fuzzypeanut-shell:prd0004-profile-final}
        browser_options=(-e FP_FRONTEND_BLOBS=/artifacts -v "$root/blobs:/artifacts:ro")
    fi
    docker run -d "${browser_options[@]}" --name "$project-gateway" --network "name=${project}_postgres,alias=gateway" \
        --network "$connected_network" -v "$root/state/gateway-state:/state:ro" -v "$root/state/gateway-tls:/run/fp:ro" \
        -e FP_GATEWAY_CONFIG_FILE=/state/ingress.json -e FP_GATEWAY_LISTEN=0.0.0.0:8446 \
        "$image_ref" >/dev/null
    test -z "$(docker port "$project-gateway")"
    if [[ "${FP_TEST_LIVE_NATIVE_UNINSTALL:-0}" != 1 ]]; then verify_live_browser_and_ingress; fi
}
