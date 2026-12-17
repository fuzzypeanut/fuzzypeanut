#!/usr/bin/env bash
# PRD 0041 qualification on a disposable machine (hosted CI runner): the complete suite with an external OIDC identity
# provider and no fp_auth, on Docker Compose or, with FP_TARGET=helm, on a disposable Restricted K3s node.
# The provider is a TEST FIXTURE ONLY: a digest-pinned Keycloak with the realm in keycloak-realm.json (synthetic users,
# a test client secret) and a certificate from a certificate authority made for this run. It runs on the host network,
# outside the installation, and the installation reaches it only at the host's address, its approved egress address
# (FP_OIDC_EGRESS). Keycloak, not the Dex the PRD first named, because the administrator step-up needs a provider that
# returns auth_time and honours prompt=login and max_age; Dex v2.44 does neither (PRD 0041, increment 1).
# Destroys the installation it creates; never run it against an installation you want to keep.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
export FP_HOME=${FP_HOME:?Set FP_HOME to a disposable directory}
evidence=${FP_EVIDENCE:-$FP_HOME-evidence}
browser_image=${FP_TEST_BROWSER_IMAGE:?Build components/shell/tests/Dockerfile and set FP_TEST_BROWSER_IMAGE}
suite=tools/installer/suite.sh
python_image=$(sed -n "s/^python_image=//p" "$suite")
keycloak_image=quay.io/keycloak/keycloak@sha256:9409c59bdfb65dbffa20b11e6f18b8abb9281d480c7ca402f51ed3d5977e6007
target=${FP_TARGET:-compose}
project=${FP_PROJECT:-fuzzypeanut}
idp=fp-qual-keycloak
mkdir -p "$evidence"
work=$(mktemp -d)
chmod 0755 "$work"
results="$evidence/qualification.txt"
pass() { printf 'PASS %s\n' "$*" | tee -a "$results"; }
measure() { printf 'MEASURE %s\n' "$*" | tee -a "$results"; }
forwarder=
cleanup() {
    [[ -z "$forwarder" ]] || kill "$forwarder" 2>/dev/null || true
    docker logs --tail 60 "$idp" >"$evidence/keycloak.log" 2>&1 || true
    docker rm -f "$idp" >/dev/null 2>&1 || true
}
trap cleanup EXIT

# The host's address on its default route: the installation's containers and Pods reach the provider there.
host_ip=$(ip -4 route get 192.0.2.1 | awk '{for (i = 1; i < NF; i++) if ($i == "src") {print $(i + 1); exit}}')
[[ -n "$host_ip" ]] || { echo 'No host address on the default route.' >&2; exit 1; }
issuer=https://idp.test:8446/realms/fuzzypeanut-test
mkdir -m 0755 "$work/idp"
docker run --rm --network none --user "$(id -u):$(id -g)" -v "$work/idp:/out" -w /out "$python_image" sh -ec '
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 2 -subj /CN=qualification-idp-ca \
        -addext keyUsage=critical,keyCertSign,cRLSign \
        -keyout ca.key -out ca.crt 2>/dev/null
    openssl req -newkey rsa:2048 -nodes -subj /CN=idp.test -keyout tls.key -out tls.csr 2>/dev/null
    printf "subjectAltName=DNS:idp.test\nextendedKeyUsage=serverAuth\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid,issuer\n" >tls.ext
    openssl x509 -req -in tls.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 2 -extfile tls.ext -out tls.crt 2>/dev/null
    rm ca.key tls.csr tls.ext; chmod 0644 ca.crt tls.crt tls.key'
printf 'test-fixture-client-secret-not-for-production' >"$work/client-secret"
chmod 0600 "$work/client-secret"
start_idp() {
    if docker inspect "$idp" >/dev/null 2>&1; then
        docker start "$idp" >/dev/null
    else
        docker run -d --name "$idp" --network host --memory 2g -v "$work/idp:/fixture:ro" \
            -v "$PWD/tools/installer/tests/keycloak-realm.json:/opt/keycloak/data/import/realm.json:ro" \
            "$keycloak_image" start-dev --import-realm --http-enabled=false --https-port=8446 \
            --https-certificate-file=/fixture/tls.crt --https-certificate-key-file=/fixture/tls.key \
            --hostname=https://idp.test:8446 --http-management-port=9446 >/dev/null
    fi
    for _ in $(seq 1 150); do
        curl -s --resolve "idp.test:8446:127.0.0.1" --cacert "$work/idp/ca.crt" -o /dev/null --fail \
            "$issuer/.well-known/openid-configuration" && return
        sleep 2
    done
    docker logs --tail 80 "$idp" >&2
    return 1
}
started=$(date +%s)
start_idp
measure "test identity provider (Keycloak) ready in $(( $(date +%s) - started )) s"
export FP_IDENTITY=oidc FP_OIDC_ISSUER=$issuer FP_OIDC_CLIENT_ID=fuzzypeanut FP_OIDC_EGRESS=$host_ip \
    FP_OIDC_CLIENT_SECRET_FILE=$work/client-secret FP_OIDC_CA_FILE=$work/idp/ca.crt

# Containers that start after a command returns attach network interfaces, and the host-network browser aborts a load
# with ERR_NETWORK_CHANGED when that happens mid-navigation: wait, up to two minutes, until Docker has reported no
# network event for 10 seconds (as qualify.sh does).
settle() {
    local deadline=$((SECONDS + 120))
    while (( SECONDS < deadline )); do
        [[ -z $(docker events --since 10s --until "$(date +%s)" --filter type=network --format '{{.Action}}') ]] && return
        sleep 2
    done
}
browser() {
    settle
    docker run --rm --network host --shm-size 512m --user "$(id -u):$(id -g)" -e HOME=/tmp \
        --add-host fp-app.localhost:127.0.0.1 --add-host fp-admin.localhost:127.0.0.1 --add-host idp.test:127.0.0.1 \
        -e FP_APP_ORIGIN=https://fp-app.localhost:8443 -e FP_ADMIN_ORIGIN=https://fp-admin.localhost:8444 \
        -e FP_IDP_ORIGIN=https://idp.test:8446 -e FP_ORGANIZATION=household -v "$work:/state" -v "$evidence:/evidence" \
        -v "$PWD/tools/installer/tests/oidc-browser.mjs:/fixture-test/test.mjs:ro" --entrypoint node "$browser_image" \
        /fixture-test/test.mjs "$1" | tee -a "$results"
}
# On Kubernetes the Shells are reached through suite.sh forward, which follows the Services' Pods from when it starts.
forward() {
    [[ "$target" == helm ]] || return 0
    [[ -z "$forwarder" ]] || { kill "$forwarder" 2>/dev/null || true; wait "$forwarder" 2>/dev/null || true; }
    bash "$suite" forward >"$work/forward.log" 2>&1 &
    forwarder=$!
    for _ in $(seq 1 30); do
        curl -sk --max-time 2 -o /dev/null https://127.0.0.1:8443/ && curl -sk --max-time 2 -o /dev/null https://127.0.0.1:8444/ && return
        sleep 1
    done
    cat "$work/forward.log" >&2
    return 1
}
psql_count() {
    local query="SELECT count(*) FROM ($1) AS found"
    if [[ "$target" == helm ]]; then
        kubectl -n fuzzypeanut-system exec statefulset/postgres -- sh -c 'PGPASSWORD="$(cat /run/fp/admin-password)" psql -U postgres -At -c "$1"' sh "$query"
    else
        docker exec "$(docker ps -q --filter "label=com.docker.compose.project=$project" --filter label=com.docker.compose.service=postgres)" \
            sh -c 'PGPASSWORD="$(cat /run/fp/admin-password)" psql -U postgres -At -c "$1"' sh "$query"
    fi
}
invitation() {
    install -m 0600 "$FP_HOME/runtime/credentials/enrollment-invitation" "$work/enrollment-invitation"
    install -m 0600 "$FP_HOME/state/administrator" "$work/actor"
}

if [[ "$target" == compose ]]; then
    # IDP-3: a provider that fails preflight stops the install before anything exists. The trailing slash makes the
    # issuer differ from the one the provider names.
    status=0
    FP_HOME=$work/refused FP_OIDC_ISSUER=$issuer/ bash "$suite" install >"$work/refused.out" 2>&1 || status=$?
    [[ $status != 0 ]] && grep -q 'OIDC_ISSUER_MISMATCH' "$work/refused.out" || { cat "$work/refused.out"; exit 1; }
    [[ ! -e "$work/refused" && -z "$(docker ps -aq --filter "label=com.docker.compose.project=$project")" ]]
    [[ -z "$(docker volume ls -q --filter "label=com.docker.compose.project=$project")" ]]
    pass 'preflight refused an issuer that differs from the one the provider names, before any container, volume or database existed'
    # The fp_auth image the shared images job built must not be needed: remove it, and the install must not build it.
    docker image rm $(docker image ls -q fuzzypeanut-fp-auth | sort -u) >/dev/null 2>&1 || true
else
    node=fp-ci-k3s
    bash tools/installer/tests/k3s-node.sh "$node" "$work/kubeconfig"
    export KUBECONFIG=$work/kubeconfig FP_TARGET=helm FP_CTR="docker exec -i $node ctr"
fi

started=$(date +%s)
bash "$suite" install | tee "$work/install.out"
measure "FP_IDENTITY=oidc install ($target): $(( $(date +%s) - started )) s"
grep -q 'installed with all seven applications, signing in through' "$work/install.out"
grep -qF "https://fp-admin.localhost:8444/api/v1/auth/oidc/callback" "$work/install.out"
grep -qF "https://fp-admin.localhost:8444/#invitation=" "$work/install.out"
pass 'FP_IDENTITY=oidc install completed unattended and printed both redirect URIs and the one-time invitation link'

# IDP-1 / IDP-2: nothing of fp_auth exists.
# fp_auth's database is fp_fp_auth with roles fp_fp_auth_migration and fp_fp_auth_runtime (provision-db.sh); a LIKE
# pattern would also match fp_authorization.
[[ "$(psql_count "SELECT 1 FROM pg_database WHERE datname ~ '^fp_fp_auth'")" == 0 ]] || { echo 'an fp_auth database exists'; exit 1; }
[[ "$(psql_count "SELECT 1 FROM pg_roles WHERE rolname ~ '^fp_fp_auth'")" == 0 ]] || { echo 'an fp_auth role exists'; exit 1; }
[[ "$(psql_count "SELECT 1 FROM pg_database WHERE datname = 'fp_oidc_wrapper'")" == 1 ]] || { echo 'no fp_oidc_wrapper database'; exit 1; }
if [[ "$target" == compose ]]; then
    services=$(docker ps -a --filter "label=com.docker.compose.project=$project" --format '{{.Label "com.docker.compose.service"}}')
    ! grep -qxE 'fp-auth|admin-auth' <<<"$services" || { echo "$services"; exit 1; }
    for service in oidc-app oidc-admin; do grep -qx "$service" <<<"$services" || { echo "no $service container"; exit 1; }; done
    [[ -z "$(docker image ls -q fuzzypeanut-fp-auth)" ]] || { echo "a fuzzypeanut-fp-auth image exists"; exit 1; }
    pass 'no fp-auth or admin-auth container, no fuzzypeanut-fp-auth image, no fp_auth database or role; both OIDC adapters run with their own database'
else
    objects=$(kubectl -n fuzzypeanut-system get deployments,secrets,services -o name)
    ! grep -qE '/(fp-auth|admin-auth)' <<<"$objects" || { echo "$objects"; exit 1; }
    for deployment in oidc-app oidc-admin; do kubectl -n fuzzypeanut-system rollout status "deployment/$deployment" --timeout=120s >/dev/null; done
    [[ -z "$(docker exec "$node" ctr -n k8s.io images ls -q | grep fuzzypeanut-fp-auth || true)" ]] || { echo "an fp-auth image is in the node"; exit 1; }
    pass 'no fp-auth or admin-auth Deployment, Secret or Service on Restricted K3s, no fp-auth image in the node, no fp_auth database or role; both OIDC adapters are ready'
fi

forward
invitation
browser enroll
browser local
browser apps
browser members
browser stepup
browser seed

bash "$suite" install | tee "$work/rerun.out"
grep -q 'already installed' "$work/rerun.out"
pass 'rerunning install on a finished installation changed nothing'

if [[ "$target" == compose ]]; then
    # IDP-10: the provider stops; sessions and applications keep serving, sign-in reports an error, then recovers.
    docker stop "$idp" >/dev/null
    browser idp_down
    start_idp
    browser signin
    pass 'after the identity provider restarted, sign-in worked again'

    bash "$suite" stop
    bash "$suite" start
    bash "$suite" health
    browser verify
    pass 'stop and start preserved the session and data'

    # IDP-11: backup, removal and restore in oidc mode.
    bash "$suite" backup "$work/backup"
    bash "$suite" remove --delete-data
    [[ ! -e "$FP_HOME" ]]
    install -d -m 0700 "$FP_HOME"
    bash "$suite" restore "$work/backup" --replace-data
    bash "$suite" health
    browser signin
    browser apps
    browser verify
    pass 'restore from the backup recovered the oidc installation, its sign-in and its data on an empty installation'

    # IDP-11: an in-place update. No earlier revision has an oidc mode, so the update goes to a new revision of this
    # checkout (an empty commit in the runner's disposable clone): every image is rebuilt under the new tag, the
    # platform and adapter databases are migrated and the platform restarts, as for any update.
    git -c user.name=qualification -c user.email=qualification@example.invalid commit -q --allow-empty \
        -m 'qualification: an update target for the oidc installation'
    bash "$suite" update | tee "$work/update.out"
    grep -q "^Updated to $(git rev-parse --short=12 HEAD)" "$work/update.out"
    bash "$suite" health
    browser signin
    browser verify
    pass 'suite.sh update moved the oidc installation to a new revision with its sign-in and data intact'
fi

# IDP-9: operator recovery of the first administrator.
bash "$suite" recover-administrator | tee "$work/recover.out"
grep -q 'The first administrator is contained' "$work/recover.out"
invitation
browser recover
browser apps
browser verify
bash "$suite" recover-administrator >/dev/null
bash "$suite" recover-administrator >/dev/null
pass 'recover-administrator contained the administrator, the recovery link restored the same account through the identity provider, and reruns are safe'

# The identity provider cannot be switched in place.
status=0
FP_IDENTITY=fp_auth bash "$suite" status >"$work/switch.out" 2>&1 || status=$?
[[ $status == 2 ]] && grep -q 'cannot be switched in place' "$work/switch.out"
pass 'an attempt to switch the installation to fp_auth was refused and changed nothing'
echo "PASS FP_IDENTITY=oidc qualification ($target)" | tee -a "$results"
