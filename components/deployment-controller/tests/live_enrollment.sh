#!/usr/bin/env bash
# Sourced by live_automatic_compose.sh when FP_TEST_LIVE_ENROLLMENT=1 (PRD 0031 increment 3). Disposable fixture only.
# The controller enrolls the workload itself: no harness-made credential bundle and no harness-admitted readiness key.
# On Compose also no Gateway workload entry and no locally present workload image; on K3s (FP_TEST_K3S=1) the
# credential bundle is the controller's own labelled Secret, written and deleted without reading Secrets.

# A workload intermediate CA (pathlen:0) under the synthetic installation CA (pathlen:1), held only by the
# reconciler, and Identity trusting the controller to admit workload readiness keys.
prepare_workload_ca() {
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
}

prepare_enrollment() {
    prepare_workload_ca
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
        openssl verify -x509_strict -purpose sslserver -CAfile gateway-ca.crt -untrusted tls.crt tls.crt >/dev/null' sh "$principal"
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

# --- K3s (FP_TEST_K3S=1) ---

# After prepare_kubernetes: the reconciler's workload CA Secret, Identity reachable from its namespace, the Helm
# chart's Secret rule on its Role, and the admission policy's controller rule applied to the fixture's service account.
prepare_kube_enrollment() {
    local addr actor=system:serviceaccount:fp-control:controller
    addr=$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$project-identity")
    kube apply -f - <<MANIFEST
apiVersion: v1
kind: Service
metadata: {name: identity, namespace: fp-control}
spec:
  ports:
  - port: 8444
---
apiVersion: discovery.k8s.io/v1
kind: EndpointSlice
metadata:
  name: fixture-identity
  namespace: fp-control
  labels: {kubernetes.io/service-name: identity}
addressType: IPv4
ports:
- {port: 8444, protocol: TCP}
endpoints:
- addresses: ["$addr"]
MANIFEST
    docker run --rm --network none --user 999:999 -v "$root/state:/state:ro" "$python" \
        python -c 'import base64,json; from pathlib import Path
print(json.dumps({"apiVersion":"v1","kind":"Secret","metadata":{"name":"enrollment","namespace":"fp-control"},
 "data":{name:base64.b64encode(Path("/state/workload-ca",name).read_bytes()).decode()
         for name in ("workload.crt","workload.key")}}))' | kube create -f - >/dev/null
    kube -n fp-workloads patch role executor --type=json \
        -p '[{"op":"add","path":"/rules/-","value":{"apiGroups":[""],"resources":["secrets"],"verbs":["create","patch","delete"]}}]' >/dev/null
    test "$(kube --as="$actor" -n fp-workloads auth can-i get secrets || true)" = no
    test "$(kube --as="$actor" -n fp-workloads auth can-i list secrets || true)" = no
    local zeros=000000000000000000000000000000000000000000000000
    if kube --as="$actor" -n fp-workloads create secret generic "fp-workload-$zeros" --from-literal=tls.crt=fixture \
        >"$root/unlabelled-secret" 2>&1; then cat "$root/unlabelled-secret"; return 1; fi
    grep -q 'may write and delete only the workload credential Secrets it enrolled' "$root/unlabelled-secret"
    echo 'PASS the controller may not get or list Secrets, and admission refused a Secret it did not label as enrolled'
}

# The admission policy names the Helm chart's controller account; the fixture's reconciler runs as fp-control's.
kube_admission_policy() {
    if [[ "$enrollment" == 1 ]]; then
        sed 's/system:serviceaccount:fuzzypeanut-system:controller/system:serviceaccount:fp-control:controller/' "$1"
    else
        cat "$1"
    fi
}

# Extra reconciler pod settings that turn enrollment on: the workload CA and the Identity admission API.
kube_enrollment_env() {
    cat <<'SETTINGS'
    - {name: FP_WORKLOAD_CA_CERT_FILE, value: /enrollment/workload.crt}
    - {name: FP_WORKLOAD_CA_KEY_FILE, value: /enrollment/workload.key}
    - {name: FP_WORKLOAD_TRUST_CA_FILE, value: /trust/ca.crt}
    - {name: FP_WORKLOAD_AUTHORIZATION_ORIGIN, value: "https://authorization:8445"}
    - {name: FP_WORKLOAD_SERVICES_ORIGIN, value: "https://gateway-services.fuzzypeanut-system.svc.cluster.local:8445"}
    - {name: FP_IDENTITY_ORIGIN, value: "https://identity:8444"}
    - {name: FP_IDENTITY_CA_FILE, value: /trust/ca.crt}
SETTINGS
}

verify_kube_enrollment() {
    local principal=$1 hash=${1#fp.workload.} secret
    secret="fp-workload-${hash:0:48}"
    kube -n fp-workloads get secret "$secret" -o json >"$root/enrolled-secret.json"
    jq -e '.type == "Opaque" and .metadata.labels["fuzzypeanut.io/enrolled-by"] == "controller" and
        (.data | keys) == ["application.json", "gateway-ca.crt", "readiness.pk8", "tls.crt", "tls.key"]' \
        "$root/enrolled-secret.json" >/dev/null
    mkdir -m 0755 "$root/enrolled"
    for file in tls.crt gateway-ca.crt application.json; do
        jq -r --arg file "$file" '.data[$file]' "$root/enrolled-secret.json" | base64 -d >"$root/enrolled/$file"
    done
    rm "$root/enrolled-secret.json"
    jq -e --arg identity "$principal" '.workloadIdentity == $identity' "$root/enrolled/application.json" >/dev/null
    docker run --rm --network none -v "$root/enrolled:/enrolled:ro" --entrypoint sh "$postgres" -ec '
        cd /enrolled
        openssl verify -x509_strict -purpose sslserver -CAfile gateway-ca.crt -untrusted tls.crt tls.crt >/dev/null
        openssl x509 -in tls.crt -noout -ext subjectAltName | grep -q "DNS:fp-$1.fp-workloads.svc.cluster.local"' \
        sh "$workload_hash"
    test "$(kube -n fp-workloads get deployment "fp-$workload_hash" \
        -o jsonpath='{.metadata.annotations.fuzzypeanut\.io/workload-credentials}')" = controller
    kube -n fp-workloads get networkpolicy "fp-platform-$workload_hash" -o json |
        jq -e --argjson rules "$((3 + ${FP_TEST_LIVE_SERVICES:-0}))" \
            '.spec.policyTypes == ["Egress"] and (.spec.egress | length) == $rules' >/dev/null
    test "$(identity_sql -c "SELECT admitted_via||':'||array_to_string(scopes,',') FROM workload_key_state
        WHERE issuer='$principal' AND withdrawn_at IS NULL")" = 'controller:identity:workload-readiness'
    echo "PASS controller enrolled $secret on K3s: labelled Secret, strict chain to the installation CA, admitted readiness key and platform egress"
}

verify_kube_unenrollment() {
    local principal=$1 hash=${1#fp.workload.}
    if kube -n fp-workloads get secret "fp-workload-${hash:0:48}" -o name >/dev/null 2>&1; then
        echo 'FAIL the enrolled Secret outlived its workload'; return 1
    fi
    test "$(identity_sql -c "SELECT count(*) FROM workload_key_state WHERE issuer='$principal' AND withdrawn_at IS NULL")" = 0
    test "$(identity_sql -c "SELECT count(*) FROM workload_key_state WHERE issuer='$principal' AND admitted_via='controller'")" -ge 1
    echo 'PASS K3s cleanup withdrew the enrolled readiness key, kept its tombstone and deleted the controller Secret'
}
