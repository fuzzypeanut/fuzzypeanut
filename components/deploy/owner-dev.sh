#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
project=fuzzypeanut-owner-dev
export FP_SECRETS_DIR="${FP_OWNER_DEV_SECRETS_DIR:-$PWD/components/deploy/.secrets/owner-dev}"
if [[ "$FP_SECRETS_DIR" != /* ]]; then
    echo 'FP_OWNER_DEV_SECRETS_DIR must be absolute.' >&2
    exit 2
fi
export FP_OWNER_DEV_POSTGRES_CONFIG_DIR="$FP_SECRETS_DIR/postgres-config"
if [[ "${1:-}" == bootstrap ]]; then
    install -d -m 700 "$FP_SECRETS_DIR" "$FP_OWNER_DEV_POSTGRES_CONFIG_DIR"
    for file in postgresql.conf pg_hba.conf provision-db.sh; do
        target="$FP_OWNER_DEV_POSTGRES_CONFIG_DIR/$file"
        [[ -f "$target" ]] || install -m 644 "components/deploy/helm/fuzzypeanut/$file" "$target"
    done
fi
if [[ -f "$FP_SECRETS_DIR/bootstrap-complete" && "${1:-}" =~ ^(start|update|contacts|contacts-refresh|mail|files|conformance)$ ]]; then
    for file in postgresql.conf pg_hba.conf provision-db.sh; do
        if [[ ! -f "$FP_OWNER_DEV_POSTGRES_CONFIG_DIR/$file" ]]; then
            echo "Missing canonical PostgreSQL configuration at $FP_OWNER_DEV_POSTGRES_CONFIG_DIR/$file." >&2
            exit 1
        fi
    done
fi
# Operator-delivered application inputs; the controller mounts this root read-only.
if [[ -d "$FP_SECRETS_DIR" ]]; then mkdir -p "$FP_SECRETS_DIR/application-inputs"; fi
if [[ "${1:-}" == qr ]]; then
    if [[ ! -t 1 ]]; then
        echo "Run qr in a private terminal with output connected directly to the screen." >&2
        exit 1
    fi
    key="$FP_SECRETS_DIR/credentials/authenticator-key"
    if [[ ! -f "$key" ]]; then
        echo "This installation has no legacy authenticator setup key." >&2
        exit 1
    fi
    if ! docker image inspect fuzzypeanut-owner-qr:local >/dev/null 2>&1; then
        docker build -q -f components/deploy/owner-dev-qr.Dockerfile -t fuzzypeanut-owner-qr:local . >/dev/null
    fi
    exec docker run --rm --network none --log-driver none --read-only --cap-drop ALL \
        --security-opt no-new-privileges --user "$(id -u):$(id -g)" \
        --mount "type=bind,source=$key,target=/run/enrollment-key,readonly" fuzzypeanut-owner-qr:local
fi
export FP_DOCKER_GROUP
FP_DOCKER_GROUP=$(stat -c '%g' /var/run/docker.sock)
python_image=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
network="${project}_postgres"
export FP_CONNECTED_ID FP_POSTGRES_ID FP_SERVICES_ID
set_connected_id() {
    FP_CONNECTED_ID=$(docker network inspect "${project}_connected" --format '{{.Id}}' 2>/dev/null ||
        printf '%064d' 0)
    # Applications that call each other reach the Gateway's private listener there (PRD 0100).
    FP_SERVICES_ID=$(docker network inspect "${project}_services" --format '{{.Id}}' 2>/dev/null ||
        printf '%064d' 0)
    # Controller-owned migrations run on the PostgreSQL network (PRD 0031).
    FP_POSTGRES_ID=$(docker network inspect "${project}_postgres" --format '{{.Id}}' 2>/dev/null ||
        printf '%064d' 0)
}
set_connected_id
dc() {
    local overlays=()
    if [[ -f "$FP_SECRETS_DIR/authorization/sharing-enabled" ]]; then
        overlays=(-f components/deploy/owner-dev-sharing.compose.yaml)
    fi
    docker compose -p "$project" -f components/deploy/compose.yaml -f components/deploy/owner-dev.compose.yaml "${overlays[@]}" "$@"
}
operator() {
    local service=$1 database=$2
    shift 2
    dc run --no-deps --rm -T -v "$FP_SECRETS_DIR/operator:/bootstrap:ro" \
        -e "FP_DATABASE_URL_FILE=/bootstrap/$database-url" "$service" "$@"
}
migrate() {
    operator identity identity migrate
    operator fp-auth fp_auth migrate
    operator authorization authorization migrate
    operator audit audit migrate
    operator registry registry catalog migrate
}
# Builds from a disposable copy of the Dockerfile that limits Rust compiler jobs to FP_CARGO_JOBS (default 2) and,
# when the buildx plugin provides BuildKit, shares the Cargo caches between components
# (tools/installer/rust-build.awk); the checkout is unchanged.
# Only a fresh, reviewed suite pin may supply a packager that runs with the development signing key.
owner_package_source() {
    local app=$1
    source tools/installer/components.sh
    unset "FP_COMPONENT_DIR_${app^^}"
    package_cache=$(mktemp -d)
    trap 'rm -rf -- "$package_cache"' EXIT
    package_source=$(XDG_CACHE_HOME="$package_cache" component_source "$app") || return 1
    package_revision=$(component_pin "$app" commit) || return 1
    package_version=$(component_pin "$app" version) || return 1
    [[ -f "$package_source/package.py" ]]
}

build_image() {
    local tag=$1 dockerfile=$2 context=$3 copy status=0 cache=0 buildkit=0
    shift 3
    if docker buildx version >/dev/null 2>&1; then cache=1 buildkit=1; fi
    copy=$(mktemp)
    if awk -v jobs="${FP_CARGO_JOBS:-2}" -v cache=$cache -f tools/installer/rust-build.awk "$dockerfile" >"$copy"; then
        DOCKER_BUILDKIT=$buildkit docker build "$@" -f "$copy" -t "$tag" "$context" || status=$?
    else
        echo 'FP_CARGO_JOBS must be a positive integer.' >&2
        status=2
    fi
    rm -f "$copy"
    return "$status"
}
# Identity's, fp_auth's, the Registry's and Authorization's Audit writer keys, and the app Gateway's reader key. An installation
# bootstrapped before they existed gains them here.
# Audit accepts a writer only for a key admitted in its database as well as listed in its trust; admission is idempotent.
audit_writers() {
    docker run --rm --network none -v "$FP_SECRETS_DIR:/owner" \
        -v "$PWD/tools/installer/configure.py:/configure.py:ro" "$python_image" python -B /configure.py audit-writers
    dc up -d --wait postgres
    local key
    for key in owner-identity owner-auth owner-registry-audit owner-authorization-audit; do
        operator audit audit workload-key admit owner-bootstrap "$key" "/bootstrap/$key.pub" >/dev/null
    done
    # The app Gateway reads a member's own Settings access (PRD 0066 S-9). Admit it once: Audit refuses a withdrawn
    # key, so a repeated attempt would stop every later start.
    if [[ ! -f "$FP_SECRETS_DIR/audit-settings-history" ]]; then
        operator audit audit workload-key admit owner-bootstrap owner-app /bootstrap/owner-app.pub >/dev/null
        touch "$FP_SECRETS_DIR/audit-settings-history"
    fi
}
# The app Gateway's private listener, its key and the trust in it for calls between applications (PRD 0100). The key is
# admitted once: Authorization refuses a withdrawn one, so a repeated attempt would stop every later start.
services_gateway() {
    docker run --rm --network none -v "$FP_SECRETS_DIR:/owner" \
        -v "$PWD/tools/installer/configure.py:/configure.py:ro" "$python_image" python -B /configure.py services-gateway
    if [[ ! -f "$FP_SECRETS_DIR/services-gateway" ]]; then
        dc up -d --wait postgres
        operator authorization authorization workload-key admit owner-bootstrap owner-services /bootstrap/owner-services.pub >/dev/null
        touch "$FP_SECRETS_DIR/services-gateway"
    fi
}
# The controller names networks by ID, which exist only after the first start with them, also after an update.
platform_up() {
    dc up -d --wait "${services[@]}"
    set_connected_id
    dc up -d --wait --no-deps controller
}
# The Registry's key for reporting to Authorization what happens to a plugin's permissions (PRD 0102). Admission is idempotent.
permission_events() {
    docker run --rm --network none -v "$FP_SECRETS_DIR:/owner" \
        -v "$PWD/tools/installer/configure.py:/configure.py:ro" "$python_image" python -B /configure.py permission-events
    dc up -d --wait postgres
    operator authorization authorization workload-key admit owner-bootstrap owner-registry-authorization \
        /bootstrap/owner-registry-authorization.pub >/dev/null
}
# Both authentication endpoints share this exact provider revision. Keep
# development overrides and the contributor cache out of credential handling.
build_owner_provider() (
    source tools/installer/components.sh
    unset FP_COMPONENT_DIR_FP_AUTH
    local cache provider revision repository
    cache=$(mktemp -d) || return 1
    trap 'rm -rf -- "$cache"' EXIT
    provider=$(XDG_CACHE_HOME="$cache" component_source fp-auth) || return 1
    revision=$(component_pin fp-auth commit) || return 1
    repository=$(component_pin fp-auth repository) || return 1
    build_image fuzzypeanut-fp-auth:owner-dev "$provider/Dockerfile" "$provider" \
        --label "org.opencontainers.image.source=$repository" \
        --label "org.opencontainers.image.revision=$revision"
)
build_images() {
    build_owner_provider || return 1
    for component in identity authorization audit gateway deployment-controller; do
        build_image "fuzzypeanut-$component:owner-dev" "components/$component/Dockerfile" "components/$component"
    done
    build_image fuzzypeanut-registry:owner-dev components/registry/Dockerfile .
    build_image fuzzypeanut-shell:owner-dev components/shell/Dockerfile . \
        --build-arg FP_GATEWAY_IMAGE=fuzzypeanut-gateway:owner-dev
}
native_application() {
    local operation=$1 organization=$2 marker="$FP_SECRETS_DIR/$3" expected_request=$4
    local execution host actual
    local -a workload
    [[ -f "$marker" ]] || return 0
    mapfile -t workload <"$marker"
    [[ ${#workload[@]} == 3 && ( "${workload[2]}" == $expected_request ||
        "${workload[2]}" == "$expected_request"-scheduling-[0-9]* ||
        "${workload[2]}" == "$expected_request"-refresh-[0-9]* ) ]]
    execution=$(printf '%s' "${organization}/${workload[2]}/${workload[0]}" | sha256sum | cut -c1-32)
    host="fp-$(printf '%s' "$execution/api" | sha256sum | cut -c1-32)"
    [[ "${workload[1]}" == "$host" ]]
    if [[ "$operation" == start ]]; then
        docker network inspect "${project}_connected" --format '{{.Internal}}' | grep -qx true
        if ! docker inspect "${project}-audit-1" --format '{{range $network, $_ := .NetworkSettings.Networks}}{{println $network}}{{end}}' |
            grep -qx "${project}_connected"; then
            docker network connect --alias audit "${project}_connected" "${project}-audit-1"
        fi
        dc exec -T controller /usr/local/bin/fp-deployment-controller reconcile-connected \
            compose "$organization" "${workload[2]}" "${workload[0]}"
    else
        actual=$(docker inspect "$host" --format '{{index .Config.Labels "fuzzypeanut.io/execution"}}' 2>/dev/null || true)
        if [[ "$actual" == "$execution" ]]; then docker stop "$host" >/dev/null; fi
    fi
}
unified_workloads() {
    local operation=$1 application
    for application in calendar documents mail spreadsheets presentations files; do
        native_application "$operation" owner-contacts "unified-$application-workload" "unified-$application"
    done
}
require_install_file() {
    if [[ ! -f "$FP_SECRETS_DIR/$1" ]]; then
        printf '%s\n' "$2" >&2
        exit 1
    fi
}
require_fresh_application() {
    if [[ -f "$FP_SECRETS_DIR/$1-complete" ]]; then
        printf '%s is already installed. Use the documented retained-data lifecycle for replacement.\n' "$1" >&2
        exit 1
    fi
}
services=(postgres identity fp-auth admin-auth authorization audit registry app admin controller activator)
case "${1:-}" in
  bootstrap)
    if ! docker image inspect fuzzypeanut-shell:owner-dev fuzzypeanut-identity:owner-dev \
        fuzzypeanut-fp-auth:owner-dev fuzzypeanut-registry:owner-dev fuzzypeanut-audit:owner-dev \
        fuzzypeanut-authorization:owner-dev fuzzypeanut-deployment-controller:owner-dev >/dev/null 2>&1; then
        build_images
    fi
    umask 077
    if [[ -f "$FP_SECRETS_DIR/bootstrap-complete" ]]; then
        echo 'Owner development installation is already bootstrapped.' >&2
        exit 1
    fi
    if [[ ! -f "$FP_SECRETS_DIR/development-ca.crt" ]]; then
        mkdir -p "$FP_SECRETS_DIR"
        docker run --rm --network none -v "$FP_SECRETS_DIR:/owner" \
            -v "$PWD/components/deploy/owner-dev-secrets.py:/generate.py:ro" "$python_image" \
            python /generate.py "$(id -u)" "$(id -g)"
    fi
    dc up -d --wait postgres
    docker run --rm --network "$network" --user 999:999 --entrypoint sh \
        -v "$FP_SECRETS_DIR/operator:/bootstrap:ro" \
        -v "$PWD/components/deploy/helm/fuzzypeanut/provision-db.sh:/etc/fp/provision-db.sh:ro" \
        postgres@sha256:6ffe8a1f493d046f17c6ba72238347d9b9c63bf90d1dd385ecee394942eaf8bc -ec '
      export PGHOST=postgres PGSSLMODE=verify-full PGSSLROOTCERT=/bootstrap/ca.crt
      export PGUSER=postgres PGPASSWORD="$(cat /bootstrap/admin-password)"
      for service in identity fp_auth authorization audit registry; do
        sh /etc/fp/provision-db.sh "$service" "/bootstrap/$service-migration-password" "/bootstrap/$service-runtime-password"
      done'
    migrate
    for key in owner-app owner-admin owner-accounts fp.local.provider; do
        operator identity identity workload-key admit owner-bootstrap "$key" "/bootstrap/$key.pub"
    done
    for key in owner-app owner-admin owner-delegate; do
        operator authorization authorization workload-key admit owner-bootstrap "$key" "/bootstrap/$key.pub"
    done
    operator audit audit workload-key admit owner-bootstrap owner-admin /bootstrap/owner-admin.pub
    audit_writers
    services_gateway
    permission_events
    operator identity identity operator owner-bootstrap add-provider fp_auth urn:fp:auth:local fp.local.provider
    operator identity identity operator owner-bootstrap enable-provider fp_auth
    actor=$(operator identity identity operator owner-bootstrap create-user 'Development owner')
    dc run --no-deps --rm -T -v "$FP_SECRETS_DIR/operator:/bootstrap:ro" \
        -v "$FP_SECRETS_DIR/credentials:/enrollment:ro" -e FP_DATABASE_URL_FILE=/bootstrap/identity-url identity \
        operator owner-bootstrap bootstrap-enrollment "$actor" fp_auth /enrollment/enrollment-invitation
    docker run --rm --network none -v "$FP_SECRETS_DIR/operator:/bootstrap" \
        "$python_image" python -c '
import json,os,sys
from pathlib import Path
p=Path("/bootstrap")
actor=sys.argv[1]
org="owner-development"
actions=json.loads((p/"actions.json").read_text())
entitlements=[]
for action in actions:
    if action=="org.fuzzypeanut.calendar.read": continue
    owner, kind, target=("fp.audit","platform.audit","records") if action=="platform.audit.read" else (
        "fp.authorization","platform.organization",org)
    entitlements.append(dict(actorId=actor,action=action,effect="allow",resource=dict(
        organizationId=org,owner=owner,type=kind,id=target,capabilityVersion="1.0.0")))
(p/"policy.json").write_text(json.dumps(dict(organization={"allow":actions},
    members={actor:{"scopes":{"allow":actions}}},groups={},entitlements=entitlements)))
os.chown(p/"policy.json",int(sys.argv[2]),999)
(p/"policy.json").chmod(0o640)
' "$actor" "$(id -u)"
    operator authorization authorization install-policy owner-bootstrap owner-development 0 /bootstrap/policy.json
    for key in owner-app owner-admin; do
        operator registry registry catalog controller-key admit-gateway "$key" owner-development default "/bootstrap/$key.pub"
    done
    operator registry registry catalog controller-key admit-admin owner-registry owner-development default /bootstrap/owner-registry.pub
    operator registry registry catalog controller-key admit owner-controller owner-development default /bootstrap/owner-controller.pub
    operator registry registry catalog controller-key admit-activator owner-activator owner-development default /bootstrap/owner-activator.pub
    touch "$FP_SECRETS_DIR/bootstrap-complete"
    platform_up
    ;;
  renew-enrollment)
    require_install_file bootstrap-complete 'The development platform must be bootstrapped before renewing enrollment.'
    actor=$(jq -er '.members | keys | if length == 1 then .[0] else error("bootstrap account is ambiguous") end' "$FP_SECRETS_DIR/operator/policy.json")
    # Keep the candidate separate until Identity commits the audited renewal.
    pending=$(mktemp "$FP_SECRETS_DIR/credentials/.enrollment-renewal.XXXXXXXX")
    docker run --rm --network none \
        -v "$pending:/invitation" "$python_image" python -c 'import os, secrets, sys; from pathlib import Path; p=Path("/invitation"); p.write_text(secrets.token_urlsafe(32)); os.chown(p,int(sys.argv[1]),999); p.chmod(0o640)' "$(id -u)"
    if ! dc run --no-deps --rm -T -v "$FP_SECRETS_DIR/operator:/bootstrap:ro" \
        -v "$pending:/enrollment/invitation:ro" -e FP_DATABASE_URL_FILE=/bootstrap/identity-url identity \
        operator owner-bootstrap bootstrap-enrollment "$actor" fp_auth /enrollment/invitation; then
        printf 'Renewal was not confirmed. Keep the protected candidate at %s in case the response was interrupted. Identity refuses renewal while an invitation is active or an administrator has enrolled.\n' "$pending" >&2
        exit 1
    fi
    mv -f -- "$pending" "$FP_SECRETS_DIR/credentials/enrollment-invitation"
    echo 'A new invitation is available in credentials/enrollment-invitation. Enroll through the Administrative Shell within one hour.'
    ;;
  recover-administrator)
    # Operator recovery of the bootstrap administrator after an exposed or lost authenticator (owner-dev.md):
    # contain the account, retire its native credentials and issue a one-hour, single-use recovery invitation. The
    # account, its memberships, data and grants are kept. Verify the owner independently before running this.
    require_install_file bootstrap-complete 'The development platform must be bootstrapped before recovery.'
    actor=${2:-$(jq -er '.members | keys | if length == 1 then .[0] else error("bootstrap account is ambiguous; pass its account ID") end' "$FP_SECRETS_DIR/operator/policy.json")}
    [[ "$actor" =~ ^[0-9a-f-]{36}$ ]] || { echo 'Pass the administrator account ID.' >&2; exit 2; }
    pending=$(mktemp "$FP_SECRETS_DIR/credentials/.recovery.XXXXXXXX")
    docker run --rm --network none \
        -v "$pending:/invitation" "$python_image" python -c 'import os, secrets, sys; from pathlib import Path; p=Path("/invitation"); p.write_text(secrets.token_urlsafe(32)); os.chown(p,int(sys.argv[1]),999); p.chmod(0o640)' "$(id -u)"
    if ! retired=$(dc run --no-deps --rm -T -v "$FP_SECRETS_DIR/operator:/bootstrap:ro" \
        -v "$pending:/enrollment/invitation:ro" -e FP_DATABASE_URL_FILE=/bootstrap/identity-url identity \
        operator owner-operator recover-account "$actor" fp_auth /enrollment/invitation); then
        rm -f -- "$pending"
        echo 'Identity refused recovery; nothing was changed.' >&2
        exit 1
    fi
    # Record the retired subjects first, so a rerun after an interruption always completes the fp_auth step.
    for subject in $retired; do
        [[ "$subject" =~ ^[0-9a-f-]{36}$ ]] || { echo 'Identity returned an unexpected credential subject.' >&2; exit 1; }
        grep -qx "$subject" "$FP_SECRETS_DIR/retired-credentials" 2>/dev/null || printf '%s\n' "$subject" >>"$FP_SECRETS_DIR/retired-credentials"
    done
    if [[ -s "$FP_SECRETS_DIR/retired-credentials" ]]; then
        # shellcheck disable=SC2046
        operator fp-auth fp_auth operator retire-account $(cat "$FP_SECRETS_DIR/retired-credentials") >/dev/null || {
            echo 'The account is contained, but its old credentials were not retired. Run recover-administrator again.' >&2
            exit 1
        }
    fi
    mv -f -- "$pending" "$FP_SECRETS_DIR/credentials/enrollment-invitation"
    echo 'The administrator is contained: every session is revoked and the old password, authenticator, recovery codes and passkeys no longer work. A one-time recovery invitation is in credentials/enrollment-invitation; the owner enrolls through the Administrative Shell ("Use an enrollment invitation") within one hour.'
    ;;
  conformance)
    require_install_file bootstrap-complete 'The conformance fixture requires a bootstrapped development platform.'
    if [[ -f "$FP_SECRETS_DIR/calendar-complete" ]]; then
        echo 'The conformance fixture is already installed.' >&2
        exit 1
    fi
    fixture=fuzzypeanut/prd0003-app-readiness:ingress
    if ! docker image inspect "$fixture" >/dev/null 2>&1; then
        echo "The development conformance image $fixture is missing. Build it from the test fixture first:" >&2
        echo "  docker build -t $fixture -f components/deployment-controller/tests/Readiness.Dockerfile components/deployment-controller/tests" >&2
        exit 1
    fi
    image=$(docker image inspect "$fixture" --format 'docker.io/{{index .RepoDigests 0}}')
    configure_calendar() {
        docker run --rm --network none -v "$FP_SECRETS_DIR:/owner" -v "$PWD:/source:ro" \
            "$python_image" python /source/components/deploy/owner-dev-conformance.py "$@"
    }
    org=owner-development
    request=owner-calendar
    if [[ ! -f "$FP_SECRETS_DIR/app/client.pem" ]]; then
        docker save "$fixture" | docker run --rm -i --network none --user "$(id -u):$(id -g)" \
            -v "$FP_SECRETS_DIR/packages:/packages" --entrypoint tar \
            postgres@sha256:6ffe8a1f493d046f17c6ba72238347d9b9c63bf90d1dd385ecee394942eaf8bc \
            -xf - -C /packages --strip-components=2 --no-same-owner blobs/sha256
        configure_calendar package "$image"
        operator registry registry catalog trust 0 /bootstrap/calendar-trust.json
        candidate=$(operator registry registry catalog stage /bootstrap/calendar-manifest.json /packages amd64 | jq -er .candidate)
        generation=$(operator registry registry catalog approve "$org" "$candidate" amd64 0 /bootstrap/calendar-approval.json | jq -er .generation)
        operator registry registry catalog intent "$org" "$candidate" amd64 "$generation" "$request" >/dev/null
        fence=$(operator registry registry catalog prepare-execution "$org" "$request" /packages | jq -er .fence)
        principal=$(dc exec -T controller /usr/local/bin/fp-deployment-controller inspect-handoff compose "$org" "$request" "$fence" |
            jq -er .workloadIdentities.api)
        owner=$(printf '%s' "$org/$request/$fence" | sha256sum | cut -c1-32)
        host="fp-$(printf '%s' "$owner/api" | sha256sum | cut -c1-32)"
        configure_calendar workload "$principal" "$host" "$candidate" "$image"
        operator identity identity workload-key admit owner-bootstrap "$principal" "/bootstrap/$principal.pub"
        operator authorization authorization install-policy owner-bootstrap "$org" 1 /bootstrap/calendar-policy.json
        dc restart app
    else
        fence=$(operator registry registry catalog prepare-execution "$org" "$request" /packages | jq -er .fence)
    fi
    owner=$(printf '%s' "$org/$request/$fence" | sha256sum | cut -c1-32)
    host="fp-$(printf '%s' "$owner/api" | sha256sum | cut -c1-32)"
    printf '%s\n%s\n' "$fence" "$host" >"$FP_SECRETS_DIR/calendar-workload"
    dc up -d --wait --no-deps controller
    dc exec -T controller /usr/local/bin/fp-deployment-controller reconcile-connected compose "$org" "$request" "$fence"
    for attempt in $(seq 1 15); do
        if dc exec -T activator /usr/local/bin/fp-deployment-controller activate-connected compose "$org" "$request" "$fence"; then
            touch "$FP_SECRETS_DIR/calendar-complete"
            exit 0
        fi
        sleep 1
    done
    exit 1
    ;;
  contacts)
    require_fresh_application contacts
    require_install_file bootstrap-complete 'Contacts requires a bootstrapped development platform.'
    require_install_file calendar-complete 'Contacts requires the development conformance fixture. See INSTALL.md section 8.'
    require_install_file app/client.pem 'Contacts requires the development Gateway workload client identity.'
    owner_package_source contacts
    source components/deploy/owner-dev-contacts.sh
    install_contacts
    ;;
  mail)
    require_fresh_application mail
    require_install_file bootstrap-complete 'Mail requires a bootstrapped development platform.'
    require_install_file app/client.pem 'Mail requires a Gateway workload client identity. The public preview does not provide the development conformance fixture that creates it.'
    owner_package_source mail
    : "${FP_MAIL_IMAGE:=fuzzypeanut-mail:owner-dev-$package_revision}"
    : "${FP_MAIL_WEB_IMAGE:=fuzzypeanut-mail-web:owner-dev-$package_revision}"
    source components/deploy/owner-dev-mail.sh
    docker image inspect "$mail_image" >/dev/null 2>&1 || build_image "$mail_image" "$package_source/Dockerfile" "$package_source"
    docker image inspect "$mail_web_image" >/dev/null 2>&1 || docker build -f "$package_source/Web.Dockerfile" -t "$mail_web_image" "$package_source"
    install_mail mail-native-dev2 "$package_version"
    ;;
  mail-test)
    source components/deploy/owner-dev-mail.sh
    mail_test
    ;;
  mail-seed)
    source components/deploy/owner-dev-mail.sh
    mail_seed
    ;;
  files)
    require_fresh_application files
    require_install_file bootstrap-complete 'Files requires a bootstrapped development platform.'
    owner_package_source files
    : "${FP_FILES_IMAGE:=fuzzypeanut-files:owner-dev-$package_revision}"
    : "${FP_FILES_WEB_IMAGE:=fuzzypeanut-files-web:owner-dev-$package_revision}"
    source components/deploy/owner-dev-files.sh
    for entry in "${unified_apps[@]}"; do
        read -r plugin marker <<<"$entry"
        require_install_file "$marker" "Files requires an existing signed $plugin workload in the unified development workspace. See INSTALL.md section 8."
    done
    if ! docker image inspect "$files_image" "$files_web_image" >/dev/null 2>&1; then
        build_image "$files_image" "$package_source/Dockerfile" "$package_source"
        docker build -f "$package_source/Web.Dockerfile" -t "$files_web_image" "$package_source"
    fi
    install_files "${2:-$package_version}"
    ;;
  files-resume)
    # Continue an interrupted rollout from its recorded state (backups/files-integration-STAMP).
    source components/deploy/owner-dev-files.sh
    activate_unified "${2:?Supply the rollout stamp}"
    ;;
  files-storage)
    source components/deploy/owner-dev-files.sh
    files_storage
    ;;
  files-quota)
    source components/deploy/owner-dev-files.sh
    shift
    files_quota "$@"
    ;;
  contacts-refresh)
    owner_package_source contacts
    source components/deploy/owner-dev-contacts.sh
    refresh_contacts "${2:?Supply the signed Contacts release version}"
    ;;
  start)
    audit_writers
    services_gateway
    permission_events
    platform_up
    if [[ -f "$FP_SECRETS_DIR/contacts-complete" ]]; then
        mapfile -t contacts <"$FP_SECRETS_DIR/contacts-workload"
        dc exec -T controller /usr/local/bin/fp-deployment-controller reconcile-connected compose owner-contacts "${contacts[2]:-owner-contacts-first}" "${contacts[0]}"
    fi
    if [[ -f "$FP_SECRETS_DIR/calendar-complete" ]]; then
        read -r fence <"$FP_SECRETS_DIR/calendar-workload"
        if ! dc exec -T controller /usr/local/bin/fp-deployment-controller reconcile-connected compose owner-development owner-calendar "$fence"; then
            echo "The Shells are running. The optional Calendar did not reconcile." >&2
            exit 1
        fi
    fi
    native_application start owner-calendar calendar-native-workload 'calendar-native-dev[23]'
    native_application start owner-documents documents-native-workload 'documents-native-dev[0-9]*'
    if [[ -f "$FP_SECRETS_DIR/mail-complete" ]]; then
        source components/deploy/owner-dev-mail.sh
        mail_test
        native_application start owner-mail mail-native-workload 'mail-native-dev[0-9]*'
    fi
    if [[ -f "$FP_SECRETS_DIR/files-complete" ]]; then source components/deploy/owner-dev-files.sh; files_storage; fi
    unified_workloads start
    ;;
  stop)
    unified_workloads stop
    dc stop "${services[@]}"
    if [[ -f "$FP_SECRETS_DIR/contacts-workload" ]]; then
        mapfile -t contacts <"$FP_SECRETS_DIR/contacts-workload"
        expected=$(printf '%s' "owner-contacts/${contacts[2]:-owner-contacts-first}/${contacts[0]}" | sha256sum | cut -c1-32)
        actual=$(docker inspect "${contacts[1]}" --format '{{index .Config.Labels "fuzzypeanut.io/execution"}}' 2>/dev/null || true)
        if [[ "$actual" == "$expected" ]]; then docker stop "${contacts[1]}" >/dev/null; fi
    fi
    if [[ -f "$FP_SECRETS_DIR/calendar-workload" ]]; then
        mapfile -t calendar <"$FP_SECRETS_DIR/calendar-workload"
        expected=$(printf '%s' "owner-development/owner-calendar/${calendar[0]}" | sha256sum | cut -c1-32)
        actual=$(docker inspect "${calendar[1]}" --format '{{index .Config.Labels "fuzzypeanut.io/execution"}}' 2>/dev/null || true)
        if [[ "$actual" == "$expected" ]]; then docker stop "${calendar[1]}" >/dev/null; fi
    fi
    native_application stop owner-calendar calendar-native-workload 'calendar-native-dev[23]'
    native_application stop owner-documents documents-native-workload 'documents-native-dev[0-9]*'
    native_application stop owner-mail mail-native-workload 'mail-native-dev[0-9]*'
    if [[ -f "$FP_SECRETS_DIR/mail-complete" ]]; then source components/deploy/owner-dev-mail.sh; mail_test_compose stop; fi
    if [[ -f "$FP_SECRETS_DIR/files-complete" ]]; then source components/deploy/owner-dev-files.sh; storage_compose stop; fi
    ;;
  reissue-certificates)
    require_install_file bootstrap-complete 'There is no bootstrapped installation to reissue certificates for.'
    docker run --rm --network none -v "$FP_SECRETS_DIR:/owner" -v "$PWD/tools/installer/certificates.py:/certificates.py:ro" \
        "$python_image" python -B /certificates.py reissue 30
    echo 'Restart with: bash components/deploy/owner-dev.sh stop && bash components/deploy/owner-dev.sh start'
    ;;
  status) dc ps;;
  logs) shift; dc logs --tail 60 "$@";;
  health)
    dc ps
    ca="$FP_SECRETS_DIR/development-ca.crt"
    curl --noproxy '*' --resolve fp-app.localhost:18443:127.0.0.1 --cacert "$ca" --fail --silent --show-error https://fp-app.localhost:18443/api/v1/auth/methods
    printf '\n'
    curl --noproxy '*' --resolve fp-admin.localhost:18444:127.0.0.1 --cacert "$ca" --fail --silent --show-error https://fp-admin.localhost:18444/api/v1/auth/methods
    printf '\n'
    if ! docker run --rm --network none -v "$FP_SECRETS_DIR:/owner:ro" -v "$PWD/tools/installer/certificates.py:/certificates.py:ro" \
        "$python_image" python -B /certificates.py check 14 >/dev/null; then
        echo 'Warning: a certificate expires within 14 days. Run: bash components/deploy/owner-dev.sh reissue-certificates' >&2
    fi
    ;;
  update)
    [[ -f "$FP_SECRETS_DIR/bootstrap-complete" ]]
    build_images
    dc up -d --wait postgres
    dc stop identity fp-auth admin-auth authorization audit registry app admin controller activator
    mkdir -p "$FP_SECRETS_DIR/backups"
    backup="$FP_SECRETS_DIR/backups/postgres-$(date -u +%Y%m%dT%H%M%SZ).sql"
    dc exec -T postgres sh -ec 'export PGPASSWORD="$(cat /run/fp/admin-password)"; exec pg_dumpall -U postgres' >"$backup.partial"
    mv "$backup.partial" "$backup"
    migrate
    docker run --rm --network none -v "$FP_SECRETS_DIR:/owner" \
        -v "$PWD/components/deploy/owner-dev-secrets.py:/generate.py:ro" "$python_image" \
        python /generate.py upgrade-trust
    audit_writers
    services_gateway
    permission_events
    platform_up
    native_application start owner-calendar calendar-native-workload 'calendar-native-dev[23]'
    native_application start owner-documents documents-native-workload 'documents-native-dev[0-9]*'
    if [[ -f "$FP_SECRETS_DIR/mail-complete" ]]; then
        source components/deploy/owner-dev-mail.sh
        mail_test
        native_application start owner-mail mail-native-workload 'mail-native-dev[0-9]*'
    fi
    if [[ -f "$FP_SECRETS_DIR/files-complete" ]]; then source components/deploy/owner-dev-files.sh; files_storage; fi
    unified_workloads start
    ;;
  *) echo "Usage: bash components/deploy/owner-dev.sh {bootstrap|renew-enrollment|recover-administrator [ACCOUNT_ID]|reissue-certificates|qr|conformance|contacts|contacts-refresh|mail|mail-test|mail-seed|files|files-resume|files-storage|files-quota|start|stop|status|health|logs|update}" >&2; exit 2;;
esac
