#!/usr/bin/env bash
# Install and operate the complete native suite from this public source checkout on Docker Compose.
#
#   suite.sh install | update | rollback | start | stop | status | health | forward | backup [DIRECTORY]
#            | restore DIRECTORY --replace-data
#            | renew-enrollment | recover-administrator | reissue-certificates | mail-servers FILE
#            | remove [--delete-data] | build-images
#
# Configuration (environment, all optional):
#   FP_HOME          private installation directory      default ~/.local/share/fuzzypeanut
#   FP_PROJECT       Compose project name                 default fuzzypeanut
#   FP_ORGANIZATION  default organization identifier      default household
#   FP_ORGANIZATION_NAME  organization name people see    default Household
#   FP_ADMIN_NAME    first administrator's display name   default Administrator
#   FP_APP_HOST / FP_ADMIN_HOST   browser host names      default fp-app.localhost / fp-admin.localhost
#   FP_APP_PORT / FP_ADMIN_PORT   HTTPS ports             default 8443 / 8444
#   FP_BIND          listen address                       default 127.0.0.1 (loopback only)
#   FP_MAIL_PUBLIC_HOSTS=1        allow Mail to reach public IMAP/SMTP hosts (default: no outbound mail)
#   FP_CARGO_JOBS    parallel Rust compiler jobs          default 2 (Cargo caches are shared; see rust-build.awk)
#   FP_BUILD_CACHE   BuildKit cache backend for image builds, such as type=gha in GitHub Actions; each image
#                    reads and writes its own scope. Needs the containerd image store, like signing.        default none
#   FP_TARGET        compose (default) or helm: the complete suite on a Restricted Kubernetes cluster (INSTALL.md,
#                    "Installing on Kubernetes with Helm"), with kubectl and helm on the PATH
#   FP_KUBE_CONTEXT  helm only: the kubeconfig context to install on       default: KUBECONFIG's current context;
#                    install records it with the cluster's identity, and later commands use only that cluster
#   FP_CTR           helm only: the node's containerd client, to load images    default "k3s ctr"
#   FP_POD_CIDR      helm only: the cluster's Pod address block                default 10.42.0.0/16 (K3s)
#   FP_COMPOSE_OVERRIDE  extra Compose file, for example explicit subnets on a host whose Docker address
#                    pools are exhausted; FP_MAIL_SUBNET and FP_CALENDAR_SUBNET then give the two egress
#                    networks their subnets
#
# Every stage records its completion under FP_HOME/state, so rerunning install after an interruption resumes and
# rerunning it on a finished installation changes nothing. Secrets stay in FP_HOME/runtime with private
# permissions; only the one-time enrollment invitation is ever printed.
#
# With Compose the seven applications are installed from the installation's local directory source
# (FP_HOME/runtime/sources/local, PRD 0031 increment 7): this checkout's builds are signed with the local org.example
# publisher key, listed in an index signed with the local index key, then fetched, verified, provisioned, enrolled and
# activated by the platform exactly as a plugin an administrator installs in the Shell. The official fuzzypeanut.org
# source is configured only once PRD 0010 supplies it (decision Q7). FP_TARGET=helm still stages directly until it
# moves to the same path.
set -euo pipefail
umask 077
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
checkout=$PWD
installer=tools/installer
python_image=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
postgres_image=postgres@sha256:64c8b0d31e4ab6ea665e8426ea406a94bf52de3c05b3a4a8bf713704eefa9328
node_image=node@sha256:49f7adaf9f1574bc45c20ea317139b39a59d7e758d0e93745e112fd85cb42623

home=${FP_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/fuzzypeanut}
[[ "$home" == /* ]] || { echo 'FP_HOME must be an absolute path.' >&2; exit 2; }
export FP_SECRETS_DIR="$home/runtime"
state="$home/state"
project=${FP_PROJECT:-fuzzypeanut}
[[ "$project" =~ ^[a-z0-9][a-z0-9_-]{0,40}$ ]] || { echo 'FP_PROJECT must be a lowercase Compose project name.' >&2; exit 2; }
# The installation's settings are fixed by its first run; later commands read them back.
settings="$home/settings"
if [[ -f "$settings" ]]; then
    # shellcheck disable=SC1090
    source "$settings"
else
    FP_ORGANIZATION=${FP_ORGANIZATION:-household}
    FP_APP_HOST=${FP_APP_HOST:-fp-app.localhost}
    FP_ADMIN_HOST=${FP_ADMIN_HOST:-fp-admin.localhost}
    FP_APP_PORT=${FP_APP_PORT:-8443}
    FP_ADMIN_PORT=${FP_ADMIN_PORT:-8444}
    FP_BIND=${FP_BIND:-127.0.0.1}
    FP_MAIL_PUBLIC_HOSTS=${FP_MAIL_PUBLIC_HOSTS:-0}
    FP_TARGET=${FP_TARGET:-compose}
    FP_CTR=${FP_CTR:-k3s ctr}
    FP_POD_CIDR=${FP_POD_CIDR:-10.42.0.0/16}
fi
FP_TARGET=${FP_TARGET:-compose}
[[ "$FP_TARGET" =~ ^(compose|helm)$ ]] || { echo 'FP_TARGET must be compose or helm.' >&2; exit 2; }
[[ "$FP_ORGANIZATION" =~ ^[a-z][a-z0-9-]{0,62}$ ]] || { echo 'FP_ORGANIZATION must be a lowercase identifier.' >&2; exit 2; }
for value in "$FP_APP_HOST" "$FP_ADMIN_HOST"; do
    [[ "$value" =~ ^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$ ]] || { echo "Invalid host name: $value" >&2; exit 2; }
done
for value in "$FP_APP_PORT" "$FP_ADMIN_PORT"; do
    [[ "$value" =~ ^[0-9]{2,5}$ ]] || { echo "Invalid port: $value" >&2; exit 2; }
done
export FP_ORGANIZATION FP_APP_HOST FP_ADMIN_HOST FP_APP_PORT FP_ADMIN_PORT FP_BIND FP_MAIL_PUBLIC_HOSTS FP_TARGET
export FP_OWNER_DEV_POSTGRES_CONFIG_DIR="$FP_SECRETS_DIR/postgres-config"
export FP_SUITE_TAG=${FP_SUITE_TAG:-$(cat "$home/tag" 2>/dev/null || git -C "$checkout" rev-parse --short=12 HEAD)}
export FP_CONNECTED_ID FP_POSTGRES_ID FP_DOCKER_GROUP
FP_DOCKER_GROUP=$(stat -c '%g' /var/run/docker.sock 2>/dev/null || echo 0)
FP_CONNECTED_ID=$(docker network inspect "${project}_connected" --format '{{.Id}}' 2>/dev/null || printf '%064d' 0)
# The controller runs controller-owned migrations on the PostgreSQL network (PRD 0031).
FP_POSTGRES_ID=$(docker network inspect "${project}_postgres" --format '{{.Id}}' 2>/dev/null || printf '%064d' 0)

# Install order: capability providers before their consumers.
apps=(contacts documents spreadsheets presentations files mail calendar)
declare -A source_dir=([contacts]=contacts-starter [calendar]=calendar [mail]=mail [documents]=documents
    [spreadsheets]=spreadsheets [presentations]=presentations [files]=files)
# Signed release versions of this source (STATUS.md). Calendar's version is fixed by its manifest template.
declare -A release=([contacts]=1.0.0-dev.23 [mail]=1.0.0-dev.7 [documents]=1.0.0-dev.19
    [spreadsheets]=1.0.0-dev.15 [presentations]=1.0.0-dev.12 [files]=1.0.0-dev.6)
platform=(postgres identity fp-auth admin-auth authorization audit registry fetcher app admin controller activator storage)

say() { printf '==> %s\n' "$*"; }
fail() { printf 'Error: %s\n' "$*" >&2; exit 1; }
done_stage() { [[ -f "$state/$1" ]]; }
mark() { mkdir -p "$(dirname "$state/$1")"; printf '%s\n' "${2:-done}" >"$state/$1"; }
dc() {
    docker compose --progress quiet -p "$project" -f components/deploy/compose.yaml -f components/deploy/owner-dev.compose.yaml \
        -f components/deploy/owner-dev-sharing.compose.yaml -f "$installer/compose.yaml" \
        ${FP_COMPOSE_OVERRIDE:+-f "$FP_COMPOSE_OVERRIDE"} "$@"
}
operator() {
    local service=$1 database=$2
    shift 2
    dc run --no-deps --rm -T -v "$FP_SECRETS_DIR/operator:/bootstrap:ro" \
        -e "FP_DATABASE_URL_FILE=/bootstrap/$database-url" "$service" "$@"
}
registry() { operator registry registry catalog "$@"; }
# Source administration (add, refresh) runs in the fetcher's container, the only one that can read the source
# directories. Installation confirmations run in the Registry's, whose native-install target queues the confirmed
# install for the controller; a confirmation recorded without that target is never provisioned.
sources() { operator fetcher registry catalog "$@"; }
configure() {
    docker run --rm --network none -e FP_MAIL_PUBLIC_HOSTS -e FP_TARGET -v "$FP_SECRETS_DIR:/owner" \
        -v "$checkout/$installer/configure.py:/configure.py:ro" "$python_image" python -B /configure.py "$@"
}
certificates() {
    docker run --rm --network none -v "$FP_SECRETS_DIR:/owner" -v "$checkout/$installer/certificates.py:/certificates.py:ro" \
        "$python_image" python -B /certificates.py "$@"
}
# The local directory source's publisher (publish.py); reads standard input for install-index.
publisher() {
    docker run --rm -i --network none -v "$FP_SECRETS_DIR:/owner" -v "$checkout/components:/components:ro" \
        -v "$checkout/$installer/publish.py:/publish.py:ro" "$python_image" python -B /publish.py "$@"
}
fp_target=compose
controller() { dc exec -T controller /usr/local/bin/fp-deployment-controller "$@"; }
activator() { dc exec -T activator /usr/local/bin/fp-deployment-controller "$@"; }
# Runs an operator command like operator, with FILE readable at /enrollment/invitation.
operator_file() {
    local file=$1 service=$2 database=$3
    shift 3
    dc run --no-deps --rm -T -v "$FP_SECRETS_DIR/operator:/bootstrap:ro" -v "$file:/enrollment/invitation:ro" \
        -e "FP_DATABASE_URL_FILE=/bootstrap/$database-url" "$service" "$@"
}
database_up() { dc up -d --wait postgres >/dev/null; }
platform_restart() { dc restart "$@" >/dev/null; }
platform_stop() { dc stop >/dev/null; }
refresh_controller() { dc up -d --wait --no-deps --force-recreate controller >/dev/null; }
# Kubernetes-only steps (tools/installer/kubernetes.sh): loading images into the cluster and provisioning a workload's
# Secret, egress policy and image reference before the controller reconciles it.
import_images() { :; }
prepare_workload() { :; }
# Compose records a started container as running at once; Kubernetes records it once its Pod is ready.
observe_running() { :; }
workload_logs() { docker logs --tail 30 "$1" >&2 || true; }
# Package blobs are read by the Registry and Shell (group 999) and by no other user; the fetcher (group 999) adds
# the blobs it verifies.
secure_packages() {
    docker run --rm --network none -v "$FP_SECRETS_DIR/packages:/packages" --entrypoint sh "$postgres_image" -ec \
        'chown -R "$1:999" /packages; chmod 0770 /packages; find /packages -type f -exec chmod 0440 {} +' sh "$(id -u)"
}
# The engine's architecture, as the Registry names it (amd64 or arm64).
architecture() { docker version --format '{{.Server.Arch}}'; }
workload_host() { printf 'fp-%s' "$(printf '%s' "$(printf '%s' "$1/$2/$3" | sha256sum | cut -c1-32)/api" | sha256sum | cut -c1-32)"; }

preflight() {
    command -v docker >/dev/null || fail 'Docker Engine is required. See INSTALL.md, Prerequisites.'
    docker compose version >/dev/null 2>&1 || fail 'The Docker Compose plugin is required.'
    for tool in git jq sha256sum stat; do command -v "$tool" >/dev/null || fail "$tool is required on the host."; done
    docker info >/dev/null 2>&1 || fail 'This account cannot use the Docker daemon.'
    # Images built by BuildKit are OCI indexes; verifying their platform manifest needs Engine API 1.48 (Docker 28).
    [[ "$(docker version --format '{{.Server.Version}}' | cut -d. -f1)" -ge 28 ]] 2>/dev/null ||
        fail 'Docker Engine 28 or later is required.'
    [[ "$(docker version --format '{{.Server.Os}}/{{.Server.Arch}}')" =~ ^linux/(amd64|arm64)$ ]] ||
        fail 'This installer supports Linux AMD64 and ARM64 hosts.'
    docker info --format '{{json .DriverStatus}}' | grep -q 'io.containerd.snapshotter' ||
        fail "Docker must use the containerd image store, which keeps image digests for signing. See INSTALL.md, Prerequisites."
}

# Builds from a disposable copy of each Dockerfile that limits Rust compiler jobs and shares the Cargo caches
# (rust-build.awk); the checkout is unchanged.
build() {
    local tag=$1 dockerfile=$2 context=$3 copy
    shift 3
    if docker image inspect "$tag" >/dev/null 2>&1; then return; fi
    docker buildx version >/dev/null 2>&1 || fail 'Building images requires the Docker buildx plugin (BuildKit).'
    copy=$(mktemp "$home/.Dockerfile.XXXXXX")
    awk -v jobs="${FP_CARGO_JOBS:-2}" -f tools/installer/rust-build.awk "$dockerfile" >"$copy" ||
        { rm -f "$copy"; fail 'FP_CARGO_JOBS must be a positive integer.'; }
    local cache=()
    if [[ -n ${FP_BUILD_CACHE:-} ]]; then
        local scope="${tag%%:*}-$(architecture)"
        cache=(--cache-from "$FP_BUILD_CACHE,scope=$scope" --cache-to "$FP_BUILD_CACHE,scope=$scope")
    fi
    printf '    %s\n' "$tag"
    DOCKER_BUILDKIT=1 docker build -q "${cache[@]}" "$@" -f "$copy" -t "$tag" "$context" >/dev/null || { rm -f "$copy"; fail "Building $tag failed."; }
    rm -f "$copy"
}

build_images() {
    say "Building images $FP_SUITE_TAG (Rust jobs: ${FP_CARGO_JOBS:-2}; the first build takes a while)"
    local component app
    for component in identity fp-auth authorization audit gateway deployment-controller; do
        build "fuzzypeanut-$component:$FP_SUITE_TAG" "components/$component/Dockerfile" "components/$component"
    done
    build "fuzzypeanut-registry:$FP_SUITE_TAG" components/registry/Dockerfile .
    build "fuzzypeanut-shell:$FP_SUITE_TAG" components/shell/Dockerfile . --build-arg "FP_GATEWAY_IMAGE=fuzzypeanut-gateway:$FP_SUITE_TAG"
    for app in "${apps[@]}"; do
        local dir=${source_dir[$app]}
        build "fuzzypeanut-$app:$FP_SUITE_TAG" "components/$dir/Dockerfile" .
        if [[ -f "components/$dir/Web.Dockerfile" ]]; then
            build "fuzzypeanut-$app-web:$FP_SUITE_TAG" "components/$dir/Web.Dockerfile" .
        else
            build "fuzzypeanut-$app-web:$FP_SUITE_TAG" "$installer/web.Dockerfile" . --build-arg "APP=$dir" --build-arg "NODE_IMAGE=$node_image"
        fi
    done
}

image_reference() {
    local reference
    # The same image can carry other names on a developer host; sign the installer's own repository name.
    reference=$(docker image inspect "fuzzypeanut-$1:$FP_SUITE_TAG" --format '{{range .RepoDigests}}{{println .}}{{end}}' 2>/dev/null |
        grep -m1 "^fuzzypeanut-$1@sha256:" || true)
    [[ "$reference" == *@sha256:* ]] || fail "The image store did not record a digest for fuzzypeanut-$1."
    printf 'docker.io/%s' "$reference"
}

initialize() {
    say 'Creating private keys, certificates and credentials'
    install -d -m 700 "$home" "$state"
    if [[ ! -f "$FP_SECRETS_DIR/development-ca.crt" ]]; then
        rm -rf "$home/.runtime"
        install -d -m 700 "$home/.runtime"
        docker run --rm --network none -e FP_BOOTSTRAP_GATEWAY_CLIENT=1 -e FP_APP_HOST -e FP_ADMIN_HOST -e FP_TARGET \
            -e FP_APP_PORT -e FP_ADMIN_PORT -v "$home/.runtime:/owner" \
            -v "$checkout/components/deploy/owner-dev-secrets.py:/generate.py:ro" "$python_image" \
            python /generate.py "$(id -u)" "$(id -g)"
        mv "$home/.runtime" "$FP_SECRETS_DIR"
    fi
    install -d -m 700 "$FP_OWNER_DEV_POSTGRES_CONFIG_DIR"
    for file in postgresql.conf pg_hba.conf provision-db.sh; do
        [[ -f "$FP_OWNER_DEV_POSTGRES_CONFIG_DIR/$file" ]] ||
            install -m 640 "components/deploy/helm/fuzzypeanut/$file" "$FP_OWNER_DEV_POSTGRES_CONFIG_DIR/$file"
    done
    # PostgreSQL (uid 999) reads its configuration; other users do not.
    docker run --rm --network none -v "$FP_OWNER_DEV_POSTGRES_CONFIG_DIR:/config" --entrypoint chown "$postgres_image" \
        -R "$(id -u):999" /config
    mkdir -p "$FP_SECRETS_DIR/application-inputs" "$FP_SECRETS_DIR/packages" "$FP_SECRETS_DIR/workload-credentials"
    configure publisher
    configure storage
    configure broker
    local app
    if [[ "$FP_TARGET" == helm ]]; then
        for app in "${apps[@]}"; do configure database "$app"; done
    else
        # The controller provisions each application's database as fp_provisioner (PRD 0031 D-1).
        configure provisioner
        publisher index-key "$(id -u)" >"$state/index-fingerprint"
    fi
}

provision() {
    docker run --rm --network "${project}_postgres" --user 999:999 --entrypoint sh \
        -v "$FP_SECRETS_DIR/operator:/bootstrap:ro" \
        -v "$checkout/components/deploy/helm/fuzzypeanut/provision-db.sh:/provision.sh:ro" "$postgres_image" -ec '
        export PGHOST=postgres PGSSLMODE=verify-full PGSSLROOTCERT=/bootstrap/ca.crt
        export PGUSER=postgres PGPASSWORD="$(cat /bootstrap/admin-password)"
        for service in "$@"; do sh /provision.sh "$service" "/bootstrap/$service-migration-password" "/bootstrap/$service-runtime-password" >/dev/null; done' sh "$@"
}

migrate_app() {
    docker run --rm --network "${project}_postgres" --read-only --cap-drop ALL --security-opt no-new-privileges \
        -v "$FP_SECRETS_DIR/operator/$1-url:/bootstrap/url:ro" -v "$FP_SECRETS_DIR/operator/ca.crt:/bootstrap/ca.crt:ro" \
        -e FP_DATABASE_URL_FILE=/bootstrap/url "fuzzypeanut-$1:$FP_SUITE_TAG" migrate >/dev/null
}

# Creates fp_provisioner, which can create databases and roles but is not the administrator (PRD 0031 D-1).
provision_provisioner() {
    docker run --rm --network "${project}_postgres" --user 999:999 --entrypoint sh \
        -v "$FP_SECRETS_DIR/operator:/bootstrap:ro" \
        -v "$checkout/components/deploy/helm/fuzzypeanut/provision-provisioner.sh:/provision.sh:ro" "$postgres_image" -ec '
        export PGHOST=postgres PGSSLMODE=verify-full PGSSLROOTCERT=/bootstrap/ca.crt
        export PGUSER=postgres PGPASSWORD="$(cat /bootstrap/admin-password)"
        sh /provision.sh /bootstrap/provisioner-password >/dev/null'
}

databases() {
    say 'Starting PostgreSQL'
    database_up
    say 'Creating databases and running migrations'
    if [[ "$FP_TARGET" == helm ]]; then
        provision identity fp_auth authorization audit registry "${apps[@]}"
    else
        # The applications' databases are provisioned by the controller when each is installed from the source.
        provision identity fp_auth authorization audit registry
        provision_provisioner
    fi
    operator identity identity migrate >/dev/null
    operator fp-auth fp_auth migrate >/dev/null
    operator authorization authorization migrate >/dev/null
    operator audit audit migrate >/dev/null
    registry migrate >/dev/null
    local app
    if [[ "$FP_TARGET" == helm ]]; then
        for app in "${apps[@]}"; do migrate_app "$app"; done
    fi
}

# One-time platform enrollment: workload keys, the native credential provider, the first administrator account,
# its one-time invitation, the organization policy and the Registry's controller keys.
bootstrap() {
    say 'Admitting platform keys and creating the first administrator invitation'
    local key actor
    if ! done_stage platform-keys; then
        # owner-controller admits the keys of the workloads the controller enrolls (PRD 0031 increment 3).
        for key in owner-app owner-admin owner-accounts fp.local.provider fp.authorization owner-controller; do
            operator identity identity workload-key admit installer "$key" "/bootstrap/$key.pub" >/dev/null
        done
        for key in owner-app owner-admin owner-delegate; do
            operator authorization authorization workload-key admit installer "$key" "/bootstrap/$key.pub" >/dev/null
        done
        for key in owner-admin owner-controller; do
            operator audit audit workload-key admit installer "$key" "/bootstrap/$key.pub" >/dev/null
        done
        operator identity identity operator installer add-provider fp_auth urn:fp:auth:local fp.local.provider >/dev/null
        operator identity identity operator installer enable-provider fp_auth >/dev/null
        mark platform-keys
    fi
    if ! done_stage administrator; then
        actor=$(operator identity identity operator installer create-user "${FP_ADMIN_NAME:-Administrator}" | tr -d '\r')
        [[ "$actor" =~ ^[0-9a-f-]{36}$ ]] || fail 'Identity did not return the administrator account.'
        mark administrator "$actor"
    fi
    actor=$(cat "$state/administrator")
    if ! done_stage enrollment; then
        operator_file "$FP_SECRETS_DIR/credentials/enrollment-invitation" identity identity \
            operator installer bootstrap-enrollment "$actor" fp_auth /enrollment/invitation >/dev/null
        mark enrollment
    fi
    if ! done_stage policy; then
        configure policy "$FP_ORGANIZATION" "$actor" members
        operator authorization authorization install-policy installer "$FP_ORGANIZATION" 0 /bootstrap/policy.json \
            "${FP_ORGANIZATION_NAME:-Household}" >/dev/null
        mark policy
    fi
    if ! done_stage registry-keys; then
        for key in owner-app owner-admin; do
            registry controller-key admit-gateway "$key" "$FP_ORGANIZATION" default "/bootstrap/$key.pub" >/dev/null
        done
        registry controller-key admit-admin owner-registry "$FP_ORGANIZATION" default /bootstrap/owner-registry.pub >/dev/null
        registry controller-key admit owner-controller "$FP_ORGANIZATION" default /bootstrap/owner-controller.pub >/dev/null
        registry controller-key admit-activator owner-activator "$FP_ORGANIZATION" default /bootstrap/owner-activator.pub >/dev/null
        registry trust 0 /bootstrap/publisher-trust.json >/dev/null
        mark registry-keys
    fi
}

start_platform() {
    # Installations created before Identity, fp_auth and the Registry wrote to Audit gain their writer keys here;
    # existing keys stay.
    configure audit-writers
    if ! done_stage audit-writers-registry; then
        # Audit accepts a writer only for a key admitted in its own database as well as listed in its trust.
        # Admission is idempotent, so an installation that admitted the first two keys admits them again.
        dc up -d --wait postgres >/dev/null
        for key in owner-identity owner-auth owner-registry-audit; do
            operator audit audit workload-key admit installer "$key" "/bootstrap/$key.pub" >/dev/null
        done
        mark audit-writers-registry
    fi
    if ! done_stage storage-volume; then
        # The provider runs as 999:999 and serves one bucket from its private volume.
        dc create storage >/dev/null 2>&1
        docker run --rm --network none -v "${project}_storage-data:/data" --entrypoint sh "$postgres_image" -ec \
            'mkdir -p /data/fuzzypeanut-files && chown 999:999 /data /data/fuzzypeanut-files && chmod 0700 /data'
        mark storage-volume
    fi
    # Mail's and Calendar's approved egress networks have no member until those workloads run, so Compose would
    # not create them. Both are internal; Mail's is not if the operator allowed public mail hosts at installation.
    local name options
    for name in mail calendar; do
        docker network inspect "${project}_$name" >/dev/null 2>&1 && continue
        options=(--internal)
        [[ "$name" == mail && "$FP_MAIL_PUBLIC_HOSTS" == 1 ]] && options=()
        [[ "$name" == mail && -n "${FP_MAIL_SUBNET:-}" ]] && options+=(--subnet "$FP_MAIL_SUBNET")
        [[ "$name" == calendar && -n "${FP_CALENDAR_SUBNET:-}" ]] && options+=(--subnet "$FP_CALENDAR_SUBNET")
        docker network create "${options[@]}" --label "com.fuzzypeanut.installation=$project" "${project}_$name" >/dev/null
    done
    # An installation made by an earlier release receives the Identity scopes this release grants.
    docker run --rm --network none -v "$FP_SECRETS_DIR:/owner" \
        -v "$checkout/components/deploy/owner-dev-secrets.py:/generate.py:ro" "$python_image" python -B /generate.py upgrade-trust
    dc up -d --wait "${platform[@]}" >/dev/null
    FP_CONNECTED_ID=$(docker network inspect "${project}_connected" --format '{{.Id}}')
    FP_POSTGRES_ID=$(docker network inspect "${project}_postgres" --format '{{.Id}}')
    # Egress profiles name networks by ID, and a restore or a recreated network changes IDs. Derive them from the
    # current networks on every start; the controller also needs the connected network's ID.
    approve_inputs
    refresh_controller
    platform_ready
}

# A restarted Identity or Authorization accepts connections before it can serve. Wait until both answer
# /health/ready (their database works) so nothing that follows, such as enrollment, races their startup.
# The check runs in Python with the CA file as its first argument and the service names after it.
ready_check='
import ssl, sys, time, urllib.request
context = ssl.create_default_context(cafile=sys.argv[1])
pending, deadline = sys.argv[2:], time.monotonic() + 180
while pending and time.monotonic() < deadline:
    for name in list(pending):
        try:
            with urllib.request.urlopen(f"https://{name}:8443/health/ready", context=context, timeout=5) as reply:
                if reply.status == 200: pending.remove(name)
        except OSError:
            pass
    if pending: time.sleep(2)
sys.exit(("not ready: " + " ".join(pending)) if pending else 0)'
platform_ready() {
    docker run --rm --network "${project}_postgres" -v "$FP_SECRETS_DIR/operator/ca.crt:/ca.crt:ro" "$python_image" \
        python -B -c "$ready_check" /ca.crt identity authorization >&2 ||
        fail 'Identity or Authorization did not become ready. See suite.sh status.'
}

approve_inputs() {
    configure approvals "$FP_ORGANIZATION" "$(docker network inspect "${project}_mail" --format '{{.Id}}')" \
        "$(docker network inspect "${project}_storage" --format '{{.Id}}')" \
        "$(docker network inspect "${project}_calendar" --format '{{.Id}}')"
}

# Sign each application with the installation's local publisher key and stage it in the Registry.
stage() {
    local app=$1 dir=${source_dir[$1]} image artifact container candidate
    image=$(image_reference "$app")
    artifact=$(mktemp -d "$home/.artifact.XXXXXX")
    container=$(docker create --network none "fuzzypeanut-$app-web:$FP_SUITE_TAG" /unused)
    docker cp "$container:/dist/main.js" "$artifact/main.js" >/dev/null
    chmod 600 "$artifact/main.js"
    docker rm "$container" >/dev/null
    # Blobs are extracted beside the store and each is moved in whole, so a killed run never leaves a partial blob under
    # its digest for a rerun to skip. Extractions a killed run left behind are removed first.
    docker save "fuzzypeanut-$app:$FP_SUITE_TAG" | docker run --rm -i --network none --user "$(id -u):$(id -g)" \
        -v "$FP_SECRETS_DIR/packages:/packages" --entrypoint sh "$postgres_image" -ec '
        rm -rf /packages/.incoming.*
        incoming=$(mktemp -d /packages/.incoming.XXXXXX)
        tar -xf - -C "$incoming" --strip-components=2 --no-same-owner blobs/sha256
        for blob in "$incoming"/*; do [ -e "/packages/${blob##*/}" ] || mv "$blob" /packages/; done
        rm -rf "$incoming"'
    docker run --rm --network none -v "$FP_SECRETS_DIR:/owner" -v "$artifact:/artifacts:ro" \
        -v "$checkout/components:/components:ro" "$python_image" sh -ec '
        app=$1 dir=$2 image=$3 version=$4 uid=$5
        cd /owner
        rm -f "operator/$app-manifest.json"
        case $app in
          contacts|mail|files)
            FP_PUBLISHER_KEY=/owner/ca/publisher.key python -B "/components/$dir/package.py" /owner "$image" \
                /artifacts/main.js /owner/operator/publisher-trust.json "$version" >/dev/null ;;
          calendar)
            python -B /components/calendar/package.py "$image" /artifacts/main.js /owner/packages org.example.fixture-key \
                >/tmp/unsigned.json
            python -B - /tmp/unsigned.json /owner/ca/publisher.key "operator/$app-manifest.json" <<"SIGN"
import base64, json, subprocess, sys
unsigned, key, output = sys.argv[1:]
manifest = json.load(open(unsigned))
canonical = json.dumps(manifest, sort_keys=True, separators=(",", ":")).encode()
open("/tmp/canonical", "wb").write(canonical)
signature = subprocess.check_output(["openssl", "pkeyutl", "-sign", "-rawin", "-inkey", key, "-in", "/tmp/canonical"])
manifest["integrity"]["signature"] = base64.urlsafe_b64encode(signature).decode().rstrip("=")
json.dump(manifest, open(output, "x"))
SIGN
            ;;
          *)
            python -B "/components/$dir/package.py" /owner/packages "$image" /artifacts/main.js /owner/ca/publisher.key \
                "operator/$app-manifest.json" --version "$version" --key-id org.example.fixture-key >/dev/null ;;
        esac
        # Approve exactly the route permission each manifest requests and its signed frontend.
        python -B -c "
import json, sys
m = json.load(open(sys.argv[1]))
json.dump({\"grants\": [r[\"id\"] for r in m[\"permissions\"][\"requests\"]], \"frontend\": True}, open(sys.argv[2], \"w\"))
" "operator/$app-manifest.json" "operator/$app-approval.json"
        chown -R "$uid:999" "operator/$app-manifest.json" "operator/$app-approval.json" packages
        chmod 0640 "operator/$app-manifest.json" "operator/$app-approval.json"' \
        sh "$app" "$dir" "$image" "${release[$app]:-}" "$(id -u)"
    rm -rf "$artifact"
    secure_packages
    candidate=$(registry stage "/bootstrap/$app-manifest.json" /packages "$(architecture)" | jq -er .candidate)
    mark "candidate/$app" "$candidate $image"
}

packages() {
    say 'Signing and staging the seven applications'
    local app
    for app in "${apps[@]}"; do done_stage "candidate/$app" || stage "$app"; done
    if ! done_stage generation; then
        local generation=0 candidate image
        for app in "${apps[@]}"; do
            read -r candidate image <"$state/candidate/$app"
            generation=$(registry approve "$FP_ORGANIZATION" "$candidate" "$(architecture)" "$generation" "/bootstrap/$app-approval.json" |
                jq -er .generation)
        done
        mark generation "$generation"
    fi
    if ! done_stage inputs; then
        approve_inputs
        for app in mail files calendar; do
            configure inputs "$app" "$(controller application-scope "$FP_ORGANIZATION" "org.example.$app" | tr -d '\r')" "$(id -u)"
        done
        refresh_controller
        mark inputs
    fi
}

activate() {
    local app=$1 request candidate image generation fence handoff principal approved host attempt
    # An application upgraded by update runs under a new request; the first installation uses suite-APP.
    request=$(cat "$state/request/$app" 2>/dev/null || echo "suite-$app")
    read -r candidate image <"$state/candidate/$app"
    generation=$(cat "$state/generation")
    if ! done_stage "intent/$app"; then
        registry intent "$FP_ORGANIZATION" "$candidate" "$(architecture)" "$generation" "$request" >/dev/null
        mark "intent/$app"
    fi
    fence=$(registry prepare-execution "$FP_ORGANIZATION" "$request" /packages | jq -er .fence)
    handoff=$(controller inspect-handoff "$fp_target" "$FP_ORGANIZATION" "$request" "$fence")
    principal=$(jq -er .workloadIdentities.api <<<"$handoff")
    # The Gateway accepts a route only for the workload image the Registry approved: for an image signed by its
    # index, that is the platform manifest, not the signed index reference.
    approved=$(jq -er .workloads.api <<<"$handoff")
    host=$(workload_host "$FP_ORGANIZATION" "$request" "$fence")
    configure workload "$app" "$principal" "$host" "$candidate" "$approved" "$FP_ORGANIZATION"
    # Admission is recorded per fence: a rerun after an interruption never admits the same key twice.
    if ! done_stage "admitted/$principal"; then
        operator identity identity workload-key admit installer "$principal" "/bootstrap/$principal.pub" >/dev/null
        if [[ -f "$FP_SECRETS_DIR/operator/$principal.audit.pub" ]]; then
            operator audit audit workload-key admit installer "$principal" "/bootstrap/$principal.audit.pub" >/dev/null
        fi
        mark "admitted/$principal"
    fi
    printf '%s\n%s\n%s\n%s\n%s\n' "$fence" "$host" "$request" "$principal" "$approved" >"$state/workload-$app.partial"
    mv "$state/workload-$app.partial" "$state/workload-$app"
    platform_restart identity authorization audit app
    platform_ready
    prepare_workload "$app" "$principal" "$host" "$approved"
    if ! controller reconcile-connected "$fp_target" "$FP_ORGANIZATION" "$request" "$fence" >/dev/null; then
        # Show what the controller compares: the approved reference against the engine's digests and volumes.
        printf 'Workload image: %s\n' "$image" >&2
        docker image inspect "${image#docker.io/}" --format 'RepoDigests={{json .RepoDigests}} Volumes={{json .Config.Volumes}}' >&2 || true
        controller inspect-handoff "$fp_target" "$FP_ORGANIZATION" "$request" "$fence" | jq -c '[.. | .image? // empty]' >&2 || true
        # The exact Engine API request the controller makes.
        curl -s -w '\n%{http_code}\n' --unix-socket /var/run/docker.sock "http://docker/images/$image/json" 2>&1 |
            jq -cR '. as $line | try (fromjson | {RepoDigests, Volumes: .Config.Volumes, Id}) catch $line' >&2 || true
        docker version --format 'Docker {{.Server.Version}} API {{.Server.APIVersion}}' >&2 || true
        # The fields the controller compares on a created workload container.
        for container in $(docker ps -aq --filter label=fuzzypeanut.io/execution); do
            docker inspect "$container" --format '{{.Name}} Image={{.Image}} ConfigImage={{.Config.Image}} User={{.Config.User}} Network={{.HostConfig.NetworkMode}} ReadOnly={{.HostConfig.ReadonlyRootfs}} CapDrop={{json .HostConfig.CapDrop}} SecurityOpt={{json .HostConfig.SecurityOpt}} NanoCpus={{.HostConfig.NanoCpus}} Memory={{.HostConfig.Memory}} Pids={{.HostConfig.PidsLimit}} Ports={{json .HostConfig.PortBindings}} Mounts={{json .Mounts}} Networks={{json .NetworkSettings.Networks}} Manifest={{json .ImageManifestDescriptor}}' >&2 || true
        done
        fail "$app did not reconcile. Rerun install to retry; see suite.sh status."
    fi
    observe_running "$host" "$request" "$fence" || fail "$app did not start. Rerun install to retry; see suite.sh status."
    local outcome=
    for attempt in $(seq 1 60); do
        if outcome=$(activator activate-connected "$fp_target" "$FP_ORGANIZATION" "$request" "$fence" 2>&1); then
            mark "active/$app"
            return
        fi
        sleep 2
    done
    printf 'Last activation attempt: %s\n' "$outcome" >&2
    workload_logs "$host"
    fail "$app did not become ready. Rerun install to retry; see suite.sh status."
}

applications() {
    say 'Activating applications (providers first)'
    local app
    for app in "${apps[@]}"; do
        if done_stage "active/$app"; then continue; fi
        printf '    %s\n' "$app"
        activate "$app"
    done
    directory
}

# The installation's local directory source (Compose; PRD 0031 increment 7). Signs APP's build with the local
# org.example publisher key and moves its verified blobs into FP_HOME/runtime/sources/local. A killed run leaves only
# the incoming directory, which the next run replaces; the source never holds a partial blob under its digest.
publish_app() {
    local app=$1 image container incoming="$FP_SECRETS_DIR/sources/.incoming-$1"
    image=$(image_reference "$app")
    rm -rf "$incoming"
    mkdir -p "$incoming/blobs"
    container=$(docker create --network none "fuzzypeanut-$app-web:$FP_SUITE_TAG" /unused)
    docker cp "$container:/dist/main.js" "$incoming/main.js" >/dev/null
    docker rm "$container" >/dev/null
    docker save "fuzzypeanut-$app:$FP_SUITE_TAG" | docker run --rm -i --network none --user "$(id -u):$(id -g)" \
        -v "$incoming/blobs:/blobs" --entrypoint tar "$postgres_image" -xf - -C /blobs --strip-components=2 \
        --no-same-owner blobs/sha256
    publisher package "$app" "${source_dir[$app]}" "$(source_version "$app")" "$image" "$(architecture)" "$(id -u)"
    rm -rf "$incoming"
    mark "published/$app" "$(source_version "$app") $image"
}

# Publishes every application whose build is not yet in the source, then signs a new index when its entries changed.
# Equal serials are accepted, so a rerun after an interruption between signing and recording re-signs harmlessly.
publish() {
    say 'Publishing the seven applications to the local source'
    local app image digest serial=0 recorded=
    for app in "${apps[@]}"; do
        image=$(image_reference "$app")
        [[ "$(cat "$state/published/$app" 2>/dev/null)" == "$(source_version "$app") $image" ]] || publish_app "$app"
    done
    digest=$(cat "$FP_SECRETS_DIR"/operator/source-entries/*.json | sha256sum | cut -c1-64)
    [[ -f "$state/source-index" ]] && read -r serial recorded <"$state/source-index"
    [[ "$digest" == "$recorded" && -f "$FP_SECRETS_DIR/sources/local/index.json" ]] && return
    serial=$((serial + 1))
    publisher index "$serial" "$(id -u)"
    docker run --rm --network none --user "$(id -u):999" -v "$FP_SECRETS_DIR/sources/.index-unsigned.json:/index.json:ro" \
        -v "$FP_SECRETS_DIR/ca/index.key:/index.key:ro" "fuzzypeanut-registry:$FP_SUITE_TAG" sign-index /index.json /index.key |
        publisher install-index "$(id -u)"
    mark source-index "$serial $digest"
}

# The local source, trusted by its index key's fingerprint; the platform fetches its index into the catalog.
configure_source() {
    local fingerprint
    fingerprint=$(cat "$state/index-fingerprint")
    if ! done_stage source; then
        sources source add local file:///sources/local/ "$fingerprint" >/dev/null
        mark source
    fi
    sources source refresh local >/dev/null || fail 'The platform could not read the local source. See suite.sh status.'
}

# Installs APP from the local source the way an administrator confirms it in the Shell: the Registry fetches and
# verifies the package, records the confirmation, and the controller provisions its database and inputs, enrolls
# and starts the workload, which the activator activates once ready.
source_install() {
    local app=$1 plugin="org.example.$1" request status outcome fence handoff principal approved host attempt
    if ! done_stage "request/$app"; then mark "request/$app" "$(cat /proc/sys/kernel/random/uuid)"; fi
    request=$(cat "$state/request/$app")
    if [[ "$app" == files ]]; then
        # Files' object-storage credential is the one operator-supplied secret of the defaults; the controller
        # copies it into the workload's inputs when it provisions Files.
        configure inputs files "$(controller application-scope "$FP_ORGANIZATION" "$plugin" | tr -d '\r')" "$(id -u)"
    fi
    registry source-install "$FP_ORGANIZATION" "$(cat "$state/administrator")" owner-registry default "$request" local \
        "$plugin" "$(source_version "$app")" "$(architecture)" >/dev/null || fail "The Registry refused to install $app."
    for attempt in $(seq 1 300); do
        status=$(registry source-install-status "$FP_ORGANIZATION" "$request")
        outcome=$(jq -r .state <<<"$status")
        case $outcome in
          active) break ;;
          refused|withdrawn) fail "$app was not installed ($outcome $(jq -r '.code // empty' <<<"$status")). See suite.sh status." ;;
        esac
        sleep 2
    done
    [[ "$outcome" == active ]] || {
        printf 'Last %s install status: %s\n' "$app" "$status" >&2
        dc logs --tail 30 registry fetcher controller activator >&2 || true
        fail "$app did not become active ($outcome). Rerun install to retry; see suite.sh status."
    }
    fence=$(jq -er .fence <<<"$status")
    handoff=$(controller inspect-handoff "$fp_target" "$FP_ORGANIZATION" "$request" "$fence")
    principal=$(jq -er .workloadIdentities.api <<<"$handoff")
    approved=$(jq -er .workloads.api <<<"$handoff")
    host=$(workload_host "$FP_ORGANIZATION" "$request" "$fence")
    printf '%s\n%s\n%s\n%s\n%s\n' "$fence" "$host" "$request" "$principal" "$approved" >"$state/workload-$app.partial"
    mv "$state/workload-$app.partial" "$state/workload-$app"
    mark "active/$app" "$(source_version "$app")"
}

# The sharing directory names each application's enrolled workload; Authorization admits each key once.
directory() {
    done_stage directory && return
    local -a entries=()
    local app entry
    for app in contacts calendar mail files documents spreadsheets presentations; do
        entries+=("$(sed -n 4p "$state/workload-$app")=$app")
    done
    configure directory "$FP_ORGANIZATION" members "${entries[@]}"
    for entry in "${entries[@]}"; do
        done_stage "directory-admitted/${entry%%=*}" && continue
        operator authorization authorization workload-key admit installer "${entry%%=*}" "/bootstrap/${entry%%=*}.pub" >/dev/null
        mark "directory-admitted/${entry%%=*}"
    done
    platform_restart identity authorization
    platform_ready
    mark directory
}

source_applications() {
    secure_packages
    publish
    configure_source
    say 'Installing applications from the local source (providers first)'
    local app
    for app in "${apps[@]}"; do
        done_stage "active/$app" && continue
        printf '    %s\n' "$app"
        source_install "$app"
    done
    directory
}

# Starts the default applications, then every other plugin installed from a source (in the Administrative Shell)
# whose fence may still run, so that start and restore bring back the whole installation.
reconcile_applications() {
    local app fence host request plugin
    local -A seen=()
    for app in "${apps[@]}"; do
        [[ -f "$state/workload-$app" ]] || continue
        { read -r fence; read -r host; read -r request; } <"$state/workload-$app"
        seen[$request]=1
        controller reconcile-connected "$fp_target" "$FP_ORGANIZATION" "$request" "$fence" >/dev/null ||
            printf 'Warning: %s did not reconcile. See suite.sh status.\n' "$app" >&2
    done
    [[ "$fp_target" == compose ]] || return 0
    while read -r request fence plugin; do
        [[ -n "$request" && -z "${seen[$request]:-}" ]] || continue
        controller reconcile-connected "$fp_target" "$FP_ORGANIZATION" "$request" "$fence" >/dev/null ||
            printf 'Warning: %s did not reconcile. See suite.sh status.\n' "$plugin" >&2
    done < <(registry native-installs "$FP_ORGANIZATION" "$fp_target" |
        jq -r '.installations[] | "\(.requestId) \(.fence) \(.pluginId)"')
}

# Stops APP's running workload, if it is the installation's current fence; reconcile starts it again.
stop_workload() {
    local fence host request expected actual
    [[ -f "$state/workload-$1" ]] || return 0
    { read -r fence; read -r host; read -r request; } <"$state/workload-$1"
    expected=$(printf '%s' "$FP_ORGANIZATION/$request/$fence" | sha256sum | cut -c1-32)
    actual=$(docker inspect "$host" --format '{{index .Config.Labels "fuzzypeanut.io/execution"}}' 2>/dev/null || true)
    if [[ "$actual" == "$expected" ]]; then docker stop "$host" >/dev/null; fi
}
# Stops the default applications and every plugin installed in the Administrative Shell (all workloads the controller
# runs on the connected network).
stop_applications() {
    local app container
    for app in "${apps[@]}"; do stop_workload "$app"; done
    for container in $(docker ps -q --filter label=fuzzypeanut.io/execution --filter "network=${project}_connected"); do
        docker stop "$container" >/dev/null
    done
}

enrollment_notice() {
    cat <<EOF

FuzzyPeanut is installed with all seven applications.

  Administrative Shell  https://$FP_ADMIN_HOST:$FP_ADMIN_PORT
  Workspace             https://$FP_APP_HOST:$FP_APP_PORT
  Certificate authority $FP_SECRETS_DIR/development-ca.crt

Trust the certificate authority in your browser, then enroll the first administrator in the Administrative
Shell within one hour using this one-time invitation:

  $(cat "$FP_SECRETS_DIR/credentials/enrollment-invitation")

If the invitation expires before anyone enrolls, run: bash tools/installer/suite.sh renew-enrollment
EOF
}

# Data primitives of backup and restore: the PostgreSQL cluster as SQL and the object store as a tar.gz stream.
dump_database() {
    dc exec -T postgres sh -ec 'export PGPASSWORD="$(cat /run/fp/admin-password)"; exec pg_dumpall -U postgres --clean --if-exists'
}
load_database() {
    dc exec -T postgres sh -ec 'export PGPASSWORD="$(cat /run/fp/admin-password)"; exec psql -X -q -v ON_ERROR_STOP=0 -U postgres -d postgres'
}
archive_objects() {
    docker run --rm --network none -v "${project}_storage-data:/data:ro" --entrypoint sh "$postgres_image" -ec 'tar czf - -C /data .'
}
restore_objects() {
    dc create storage >/dev/null 2>&1
    docker run --rm -i --network none -v "${project}_storage-data:/data" --entrypoint sh "$postgres_image" -ec 'tar xzf - -C /data'
}
# Removes the PostgreSQL and object-storage volumes before a restore, once teardown has stopped everything using them.
reset_data() { docker volume rm "${project}_postgres-data" "${project}_storage-data" >/dev/null 2>&1 || true; }

backup() {
    local target=${1:-$home/backups/$(date -u +%Y%m%dT%H%M%SZ)}
    [[ -f "$state/directory" ]] || fail 'There is no completed installation to back up.'
    [[ ! -e "$target" ]] || fail "$target already exists."
    install -d -m 700 "$(dirname "$target")" "$target.partial"
    say "Backing up to $target"
    database_up
    dump_database | gzip >"$target.partial/postgres.sql.gz"
    archive_objects >"$target.partial/storage.tar.gz"
    # Some private files belong to the service accounts, so the archive is written as root in a container.
    docker run --rm --network none -v "$home:/home:ro" -v "$target.partial:/backup" --entrypoint sh "$postgres_image" -ec \
        'umask 077; tar czf /backup/installation.tar.gz -C /home settings tag state runtime
         chown '"$(id -u):$(id -g)"' /backup/installation.tar.gz'
    (cd "$target.partial" && sha256sum postgres.sql.gz storage.tar.gz installation.tar.gz >SHA256SUMS)
    chmod 600 "$target.partial"/*
    mv "$target.partial" "$target"
    echo "Backup complete: $target"
    echo 'It contains every private key and credential of this installation. Store it as you would a password.'
}

# Stop and remove the running installation's containers; its volumes stay. Application containers hold no data, and
# restoring recreates the networks they were attached to; reconcile creates them again from their approved definitions.
teardown() {
    local container
    stop_applications
    for container in $(docker ps -aq --filter label=fuzzypeanut.io/execution --filter "network=${project}_connected"); do
        docker rm -f "$container" >/dev/null
    done
    dc down --remove-orphans >/dev/null 2>&1 || true
}

# Stop every writer: the controllers first, so that none restarts an application, then the applications, then the
# platform services, object storage and PostgreSQL. Containers and data stay.
quiesce() {
    local container
    dc stop controller activator >/dev/null 2>&1 || true
    for container in $(docker ps -q --filter label=fuzzypeanut.io/execution --filter "network=${project}_connected"); do
        docker stop "$container" >/dev/null
    done
    dc stop >/dev/null
}

installed_apps() {
    local app
    for app in "${apps[@]}"; do [[ -f "$state/workload-$app" ]] && printf '%s\n' "$app"; done
    return 0
}

# Fail unless every image an installation of revision TAG runs is on this host: the platform services' and those of
# the applications named.
require_images() {
    local tag=$1 image missing=()
    shift
    for image in identity fp-auth authorization audit registry shell deployment-controller "$@"; do
        docker image inspect "fuzzypeanut-$image:$tag" >/dev/null 2>&1 || missing+=("fuzzypeanut-$image:$tag")
    done
    [[ ${#missing[@]} == 0 ]] || fail "These images of revision $tag are not on this host: ${missing[*]}. Nothing was changed."
}

# Fail, changing nothing, unless SOURCE is a complete, readable backup of revision REVISION whose images are present.
check_backup() {
    local source=$1 revision=$2 tag
    [[ -f "$source/SHA256SUMS" ]] || fail "$source is not a complete backup. Nothing was changed."
    (cd "$source" && sha256sum --quiet -c SHA256SUMS) || fail 'The backup failed its checksum verification. Nothing was changed.'
    tag=$(tar xzOf "$source/installation.tar.gz" tag 2>/dev/null) || fail 'The backup cannot be read. Nothing was changed.'
    [[ "$tag" == "$revision" ]] || fail "This backup belongs to revision $tag. Restore it with that revision's own installer. Nothing was changed."
    # shellcheck disable=SC2046
    require_images "$tag" $(tar tzf "$source/installation.tar.gz" | sed -n 's|^state/workload-\([a-z-]*\)$|\1|p')
}

restore() {
    local source=${1:-}
    [[ -n "$source" && "${2:-}" == --replace-data ]] ||
        fail 'Usage: suite.sh restore BACKUP_DIRECTORY --replace-data (replaces all data of this installation).'
    source=$(realpath "$source")
    # Everything that can refuse the restore is checked before anything is stopped or deleted.
    check_backup "$source" "$(git -C "$checkout" rev-parse --short=12 HEAD)"
    say "Restoring $source"
    teardown
    reset_data
    docker run --rm --network none -v "$home:/home" -v "$source/installation.tar.gz:/installation.tar.gz:ro" \
        --entrypoint sh "$postgres_image" -ec \
        'rm -rf /home/runtime /home/state /home/settings /home/tag; tar xzpf /installation.tar.gz --same-owner -C /home'

    # shellcheck disable=SC1091
    source "$settings"
    FP_SUITE_TAG=$(cat "$home/tag")
    import_images
    restore_objects <"$source/storage.tar.gz"
    database_up
    # A full-cluster dump always re-creates the connected superuser, which fails harmlessly; any other error stops.
    gunzip -c "$source/postgres.sql.gz" | load_database >/dev/null 2>"$home/.restore-errors"
    if grep -v -e 'role "postgres" already exists' -e 'current user cannot be dropped' "$home/.restore-errors" | grep -q 'ERROR'; then
        cat "$home/.restore-errors" >&2
        fail 'The database restore reported errors. The installation is stopped; rerun restore after fixing the cause.'
    fi
    rm -f "$home/.restore-errors"
    secure_packages
    start_platform
    reconcile_applications
    echo 'Restore complete.'
}

# Signed release version this checkout builds for APP, and the version the installation runs.
source_version() {
    if [[ $1 == calendar ]]; then jq -er .version components/calendar/manifest.template.json; else echo "${release[$1]}"; fi
}
installed_version() { jq -er .version "$FP_SECRETS_DIR/operator/$1-manifest.json"; }

# Replace APP's workload with this checkout's signed release, keeping its data: withdraw the approval, retire the
# running fence with data retained, migrate with the new image, approve the new candidate and activate it under a
# new request (the same retained reinstall owner-dev uses).
upgrade_app() {
    local app=$1 plugin="org.example.$1" version generation fence host request retirement outcome
    version=$(source_version "$app")
    { read -r fence; read -r host; read -r request; } <"$state/workload-$app"
    printf '    %s %s -> %s\n' "$app" "$(installed_version "$app")" "$version"
    rm -f "$state/candidate/$app"
    stage "$app"
    generation=$(cat "$state/generation")
    generation=$(registry revoke-approval "$FP_ORGANIZATION" "$plugin" "$generation" | jq -er .generation)
    mark generation "$generation"
    retirement="suite-$app-retire-$version"
    registry uninstall-retain "$FP_ORGANIZATION" "$plugin" "$retirement" "$fp_target" "$generation" >/dev/null
    # The withdrawn handoff makes the controller remove the old runtime and record its cleanup.
    if outcome=$(controller reconcile-connected "$fp_target" "$FP_ORGANIZATION" "$request" "$fence" 2>&1); then
        fail "$app: the retired workload was still allowed to run."
    fi
    [[ "$outcome" == *HANDOFF_DENIED* ]] || fail "$app: the retired workload did not stop: $outcome"
    registry uninstall-retain "$FP_ORGANIZATION" "$plugin" "$retirement" "$fp_target" "$generation" |
        jq -e '.state == "uninstalled" and .data == "retained"' >/dev/null || fail "$app: uninstall did not retain its data."
    migrate_app "$app"
    generation=$(registry approve "$FP_ORGANIZATION" "$(cut -d' ' -f1 "$state/candidate/$app")" "$(architecture)" "$generation" \
        "/bootstrap/$app-approval.json" | jq -er .generation)
    mark generation "$generation"
    mark "request/$app" "suite-$app-$version"
    rm -f "$state/intent/$app" "$state/active/$app" "$state/workload-$app"
}

# The same retained reinstall for an application installed from the local source (Compose): the new release is
# fetched from the source and verified like any download, and the controller migrates its existing database when it
# provisions the new fence. The Registry refuses an in-place upgrade of a plugin with a database
# (STATEFUL_RELEASE_CHANGE_REQUIRES_RECOVERY), so the installer retires the old fence with its data retained instead.
source_upgrade_app() {
    local app=$1 plugin="org.example.$1" version fetch status attempt candidate generation fence host request retirement outcome
    version=$(source_version "$app")
    { read -r fence; read -r host; read -r request; } <"$state/workload-$app"
    printf '    %s -> %s\n' "$app" "$version"
    fetch=$(cat /proc/sys/kernel/random/uuid)
    for attempt in $(seq 1 300); do
        status=$(sources source-fetch local "$plugin" "$version" "$(architecture)" "$fetch")
        case $(jq -r .state <<<"$status") in
          staged) break ;;
          refused) fail "$app $version was refused by the source: $(jq -r .code <<<"$status")" ;;
        esac
        sleep 2
    done
    candidate=$(jq -er 'select(.state == "staged") | .candidate' <<<"$status") || fail "$app $version was not fetched in time."
    generation=$(registry generation "$FP_ORGANIZATION" | jq -er .generation)
    generation=$(registry revoke-approval "$FP_ORGANIZATION" "$plugin" "$generation" | jq -er .generation)
    retirement=$(cat /proc/sys/kernel/random/uuid)
    registry uninstall-retain "$FP_ORGANIZATION" "$plugin" "$retirement" "$fp_target" "$generation" >/dev/null
    # The withdrawn handoff makes the controller remove the old runtime and record its cleanup.
    if outcome=$(controller reconcile-connected "$fp_target" "$FP_ORGANIZATION" "$request" "$fence" 2>&1); then
        fail "$app: the retired workload was still allowed to run."
    fi
    [[ "$outcome" == *HANDOFF_DENIED* ]] || fail "$app: the retired workload did not stop: $outcome"
    registry uninstall-retain "$FP_ORGANIZATION" "$plugin" "$retirement" "$fp_target" "$generation" |
        jq -e '.state == "uninstalled" and .data == "retained"' >/dev/null || fail "$app: uninstall did not retain its data."
    generation=$(registry approve "$FP_ORGANIZATION" "$candidate" "$(architecture)" "$generation" \
        "/bootstrap/$app-approval.json" | jq -er .generation)
    request=$(cat /proc/sys/kernel/random/uuid)
    registry intent "$FP_ORGANIZATION" "$candidate" "$(architecture)" "$generation" "$request" >/dev/null
    fence=$(registry prepare-execution "$FP_ORGANIZATION" "$request" /packages | jq -er .fence)
    controller provision "$fp_target" "$FP_ORGANIZATION" "$request" "$fence" >/dev/null ||
        fail "$app $version could not be provisioned."
    controller reconcile-connected "$fp_target" "$FP_ORGANIZATION" "$request" "$fence" >/dev/null ||
        fail "$app $version did not start."
    for attempt in $(seq 1 60); do
        if outcome=$(activator activate-connected "$fp_target" "$FP_ORGANIZATION" "$request" "$fence" 2>&1); then break; fi
        outcome="FAILED $outcome"
        sleep 2
    done
    if [[ "$outcome" == FAILED* ]]; then
        workload_logs "$(workload_host "$FP_ORGANIZATION" "$request" "$fence")"
        fail "$app $version did not become ready: ${outcome#FAILED }"
    fi
    local handoff principal approved
    handoff=$(controller inspect-handoff "$fp_target" "$FP_ORGANIZATION" "$request" "$fence")
    principal=$(jq -er .workloadIdentities.api <<<"$handoff")
    approved=$(jq -er .workloads.api <<<"$handoff")
    host=$(workload_host "$FP_ORGANIZATION" "$request" "$fence")
    printf '%s\n%s\n%s\n%s\n%s\n' "$fence" "$host" "$request" "$principal" "$approved" >"$state/workload-$app.partial"
    mv "$state/workload-$app.partial" "$state/workload-$app"
    mark "request/$app" "$request"
    mark "active/$app" "$version"
}

# Update to this checkout. Build the new images while the installation still serves, then stop every writer, take
# the backup a failure returns to, migrate and restart the platform, upgrade every application whose signed release
# changed and refresh the sharing-directory admissions. Any failure, or a rerun after an interruption, stops what runs
# and restores the backup; nothing runs in between.
update() {
    local old new target
    [[ -f "$state/directory" || -f "$home/update-in-progress" ]] || fail 'FuzzyPeanut is not installed. Run install first.'
    if [[ -f "$home/update-in-progress" ]]; then
        echo 'An earlier update did not finish; restoring the installation from before it.' >&2
        quiesce
        rollback_update
        fail 'Rolled back the interrupted update. Run update again.'
    fi
    old=$(cat "$home/tag")
    new=$(git -C "$checkout" rev-parse --short=12 HEAD)
    [[ "$old" != "$new" ]] || { echo "Already up to date ($new)."; return; }
    # Decision Q8: an installation whose applications were staged directly, before the local source, is not
    # migrated. Back it up, remove it and install this release, then restore the applications' data.
    [[ "$FP_TARGET" == helm || -f "$state/source" ]] ||
        fail 'This installation predates installing applications from a source and cannot be updated in place. Back it up, then reinstall (INSTALL.md, section 10). Nothing was changed.'
    # A failed update returns to revision $old with its own installer and images, so both must be here first.
    git -C "$checkout" cat-file -e "$old^{commit}" 2>/dev/null ||
        fail "Rolling back a failed update needs the installed revision $old in this checkout. Fetch it, then run update again. Nothing was changed."
    # shellcheck disable=SC2046
    require_images "$old" $(installed_apps)
    ( export FP_SUITE_TAG=$new; build_images )
    target="$home/backups/before-update-$new-$(date -u +%Y%m%dT%H%M%SZ)"
    # An update interrupted while backing up leaves only a partial backup, which nothing can restore.
    rm -rf -- "$home"/backups/before-update-*.partial
    printf '%s %s %s\n' "$old" "$new" "$target" >"$home/update-in-progress"
    say 'Stopping FuzzyPeanut for the update'
    quiesce
    backup "$target"
    say "Updating $old -> $new"
    # errexit is ignored inside a subshell used as a condition, so the status is taken afterwards instead.
    local status=0
    set +e
    ( set -e
        export FP_SUITE_TAG=$new
        import_images
        operator identity identity migrate >/dev/null
        operator fp-auth fp_auth migrate >/dev/null
        operator authorization authorization migrate >/dev/null
        operator audit audit migrate >/dev/null
        registry migrate >/dev/null
        printf '%s\n' "$new" >"$home/tag"
        start_platform
        reconcile_applications
        say 'Upgrading applications whose signed release changed'
        if [[ "$FP_TARGET" == helm ]]; then
            for app in "${apps[@]}"; do
                [[ "$(installed_version "$app")" == "$(source_version "$app")" ]] || upgrade_app "$app"
            done
            rm -f "$state/directory"
            applications
        else
            changed=()
            for app in "${apps[@]}"; do
                [[ "$(installed_version "$app")" == "$(source_version "$app")" ]] || changed+=("$app")
            done
            secure_packages
            publish
            configure_source
            for app in "${changed[@]}"; do source_upgrade_app "$app"; done
            rm -f "$state/directory"
            directory
        fi
    )
    status=$?
    set -e
    if [[ $status != 0 ]]; then
        echo 'The update failed; stopping it and restoring the installation from before it.' >&2
        quiesce
        rollback_update
        fail "Update to $new failed and was rolled back to $old. Nothing was lost."
    fi
    mv -f "$home/update-in-progress" "$home/last-update"
    echo "Updated to $new. The backup from before the update is $target; suite.sh rollback returns to it."
}

# Return to the installation from before the last (or an unfinished) update. Data changed since that update is lost.
# Whether the backup can be restored (readable, of the earlier revision, its images present, that revision's
# installer available) is checked before anything is stopped, so a refused rollback leaves what runs untouched.
rollback_update() {
    local record old new target tooling status=0
    local -a action
    record=$(cat "$home/update-in-progress" 2>/dev/null || cat "$home/last-update" 2>/dev/null) ||
        fail 'There is no update to roll back.'
    read -r old new target <<<"$record"
    if [[ -d "$target" ]]; then
        check_backup "$target" "$old"
        action=(restore "$target" --replace-data)
    elif [[ -f "$home/update-in-progress" && "$(cat "$home/tag")" == "$old" ]]; then
        # The update stopped before its backup was complete, so it had changed nothing but stopping the installation.
        # shellcheck disable=SC2046
        require_images "$old" $(installed_apps)
        action=(start)
    else
        fail "The backup from before the update, $target, is missing. Nothing was changed."
    fi
    if [[ "$(git -C "$checkout" rev-parse --short=12 HEAD)" == "$old" ]]; then
        if [[ ${action[0]} == restore ]]; then
            restore "${action[@]:1}"
        else
            start_platform
            reconcile_applications
        fi
    else
        # The backup's images and data belong to revision $old, so its own Compose definitions and start-up steps
        # bring it back. This checkout first takes down what it is running now.
        rm -rf -- "$home"/.rollback.*
        git -C "$checkout" worktree prune
        tooling=$(mktemp -d "$home/.rollback.XXXXXX")
        git -C "$checkout" worktree add -q --detach "$tooling/checkout" "$old" || {
            rmdir "$tooling"
            fail "Rollback needs revision $old in this checkout. Fetch it, then run rollback again. Nothing was changed."
        }
        teardown
        env -u FP_SUITE_TAG bash "$tooling/checkout/$installer/suite.sh" "${action[@]}" || status=$?
        git -C "$checkout" worktree remove --force "$tooling/checkout"
        rmdir "$tooling"
        [[ $status == 0 ]] || fail "Returning to revision $old failed; run rollback again."
    fi
    rm -f "$home/update-in-progress" "$home/last-update"
    echo "Rolled back to $old."
}

show_status() {
    local app host
    dc ps --format 'table {{.Service}}\t{{.Status}}'
    for app in "${apps[@]}"; do
        if [[ -f "$state/workload-$app" ]]; then
            host=$(sed -n 2p "$state/workload-$app")
            printf '%-14s %s\n' "$app" "$(docker inspect "$host" --format '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}' 2>/dev/null || echo missing)"
        else
            printf '%-14s %s\n' "$app" 'not installed'
        fi
    done
}

# Both Shells answer over HTTPS with the installation's certificate at ADDRESS (default: where they listen).
check_shells() {
    local address=${1:-$FP_BIND} role host port
    # A wildcard bind is reachable on loopback; a specific address is checked where it listens.
    [[ "$address" == 0.0.0.0 || "$address" == '::' ]] && address=127.0.0.1
    for role in app admin; do
        if [[ $role == app ]]; then host=$FP_APP_HOST port=$FP_APP_PORT; else host=$FP_ADMIN_HOST port=$FP_ADMIN_PORT; fi
        curl --noproxy '*' --resolve "$host:$port:$address" --cacert "$FP_SECRETS_DIR/development-ca.crt" \
            --fail --silent --show-error --output /dev/null "https://$host:$port/api/v1/auth/methods" ||
            fail "The $role Shell at https://$host:$port is not healthy."
        echo "$role Shell healthy: https://$host:$port"
    done
}

# Waits until HOST, a running application workload, reports healthy.
workload_ready() {
    local attempt
    for attempt in $(seq 1 60); do
        [[ $(docker inspect "$1" --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}') =~ ^(healthy|running)$ ]] &&
            return 0
        sleep 2
    done
    return 1
}
sync_inputs() { :; }

remove_installation() {
    local container
    stop_applications
    for container in $(docker ps -aq --filter label=fuzzypeanut.io/execution --filter "network=${project}_connected"); do
        docker rm -f "$container" >/dev/null
    done
    if [[ "${1:-}" == --delete-data ]]; then
        [[ -f "$settings" && "$home" != "$HOME" && "$home" != / ]] || fail "$home does not look like an installation directory."
        dc down --volumes --remove-orphans >/dev/null
        docker network rm "${project}_mail" "${project}_calendar" >/dev/null 2>&1 || true
        docker run --rm --network none -v "$(dirname "$home"):/parent" --entrypoint sh "$postgres_image" -ec \
            'rm -rf "/parent/$1"' sh "$(basename "$home")"
        echo 'Removed the installation and deleted all of its data.'
    else
        dc down --remove-orphans >/dev/null
        echo "Removed the containers. Data is retained in Docker volumes and $home; start resumes it."
    fi
}

forward() { fail 'Docker Compose publishes both Shells itself; forward is for FP_TARGET=helm.'; }

# FP_TARGET=helm replaces the Compose steps above with their Kubernetes equivalents; every stage below is shared.
if [[ "$FP_TARGET" == helm ]]; then
    # shellcheck source=tools/installer/kubernetes.sh
    source "$installer/kubernetes.sh"
    bind_cluster "${1:-}"
fi

case "${1:-}" in
  install)
    preflight
    install -d -m 700 "$home"
    if [[ ! -f "$settings" ]]; then
        printf 'FP_ORGANIZATION=%q\nFP_APP_HOST=%q\nFP_ADMIN_HOST=%q\nFP_APP_PORT=%q\nFP_ADMIN_PORT=%q\nFP_BIND=%q\nFP_MAIL_PUBLIC_HOSTS=%q\nFP_COMPOSE_OVERRIDE=%q\nFP_MAIL_SUBNET=%q\nFP_CALENDAR_SUBNET=%q\nFP_TARGET=%q\nFP_CTR=%q\nFP_POD_CIDR=%q\n' \
            "$FP_ORGANIZATION" "$FP_APP_HOST" "$FP_ADMIN_HOST" "$FP_APP_PORT" "$FP_ADMIN_PORT" "$FP_BIND" "$FP_MAIL_PUBLIC_HOSTS" \
            "${FP_COMPOSE_OVERRIDE:-}" "${FP_MAIL_SUBNET:-}" "${FP_CALENDAR_SUBNET:-}" "$FP_TARGET" "$FP_CTR" "$FP_POD_CIDR" >"$settings"
    fi
    [[ -f "$home/tag" ]] || printf '%s\n' "$FP_SUITE_TAG" >"$home/tag"
    if [[ -f "$state/directory" ]]; then
        echo 'FuzzyPeanut is already installed. Use start, stop, status or health.'
        exit 0
    fi
    # Scratch files an interrupted run left behind.
    rm -rf "$home"/.artifact.* "$home"/.Dockerfile.*
    build_images
    import_images
    done_stage initialized || { initialize; mark initialized; }
    done_stage databases || { databases; mark databases; }
    bootstrap
    say 'Starting the platform'
    start_platform
    if [[ "$FP_TARGET" == helm ]]; then
        packages
        applications
    else
        source_applications
    fi
    enrollment_notice
    ;;
  start)
    [[ ! -f "$home/update-in-progress" ]] ||
        fail 'An update did not finish. Run update to restore the installation from before it, or rollback.'
    [[ -f "$state/directory" ]] || fail 'FuzzyPeanut is not installed. Run install first.'
    start_platform
    reconcile_applications
    echo "Started. Workspace: https://$FP_APP_HOST:$FP_APP_PORT"
    ;;
  stop)
    stop_applications
    platform_stop
    echo 'Stopped. All data is retained.'
    ;;
  status) show_status ;;
  health)
    check_shells
    certificates check 14 >/dev/null ||
        echo 'Warning: a certificate expires within 14 days. Run: bash tools/installer/suite.sh reissue-certificates' >&2
    ;;
  reissue-certificates)
    [[ -f "$state/initialized" ]] || fail 'There is no installation to reissue certificates for.'
    certificates reissue 30
    platform_restart
    platform_ready
    stop_applications
    reconcile_applications
    certificates check 30 >/dev/null && echo 'Every certificate is valid for at least 30 more days.'
    ;;
  mail-servers)
    # Approve private IMAP/SMTP servers for Mail (INSTALL.md, "Connecting a private mail server"), replacing any earlier
    # list, then restart Mail so it loads them. Mail must be able to reach them from its egress network.
    [[ -f "$state/workload-mail" ]] || fail 'Mail is not installed. Run install first.'
    [[ "$fp_target" == compose ]] || fail 'mail-servers is not yet available with FP_TARGET=helm (INSTALL.md, section 14).'
    [[ -f "${2:-}" ]] || fail 'Usage: suite.sh mail-servers FILE'
    scope=$(controller application-scope "$FP_ORGANIZATION" org.example.mail | tr -d '\r')
    docker run --rm -i --network none -v "$FP_SECRETS_DIR:/owner" -v "$checkout/$installer/configure.py:/configure.py:ro" \
        "$python_image" python -B /configure.py mail-servers "$scope" "$(id -u)" <"$2"
    { read -r fence; read -r host; read -r request; } <"$state/workload-mail"
    sync_inputs
    stop_workload mail
    controller reconcile-connected "$fp_target" "$FP_ORGANIZATION" "$request" "$fence" >/dev/null ||
        fail 'Mail did not restart. See suite.sh status.'
    workload_ready "$host" || fail 'Mail did not become ready. See suite.sh status.'
    echo 'Mail restarted with the approved servers.'
    ;;
  build-images)
    # Only build (or keep) this checkout's images, as install would, for example to share them between CI jobs.
    preflight
    install -d -m 700 "$home"
    build_images
    ;;
  forward) forward ;;
  update) update ;;
  rollback) rollback_update ;;
  backup) backup "${2:-}" ;;
  restore) restore "${2:-}" "${3:-}" ;;
  renew-enrollment)
    [[ -f "$state/enrollment" ]] || fail 'There is no installation to renew enrollment for.'
    actor=$(cat "$state/administrator")
    pending=$(mktemp "$FP_SECRETS_DIR/credentials/.enrollment-renewal.XXXXXXXX")
    docker run --rm --network none -v "$pending:/invitation" "$python_image" python -c \
        'import os, secrets, sys; from pathlib import Path; p=Path("/invitation"); p.write_text(secrets.token_urlsafe(32)); os.chown(p,int(sys.argv[1]),999); p.chmod(0o640)' "$(id -u)"
    if ! operator_file "$pending" identity identity \
        operator installer bootstrap-enrollment "$actor" fp_auth /enrollment/invitation >/dev/null; then
        rm -f "$pending"
        fail 'Identity refused renewal. It refuses while an invitation is still active or after the administrator enrolled.'
    fi
    mv -f "$pending" "$FP_SECRETS_DIR/credentials/enrollment-invitation"
    enrollment_notice
    ;;
  recover-administrator)
    # Operator recovery of the first administrator (INSTALL.md section 15): contain the account, retire its native
    # credentials and issue a one-hour, single-use recovery invitation. The account, its organization membership,
    # data and grants are kept. Verify the owner independently before running this.
    [[ -f "$state/enrollment" ]] || fail 'There is no installation to recover.'
    actor=$(cat "$state/administrator")
    pending=$(mktemp "$FP_SECRETS_DIR/credentials/.recovery.XXXXXXXX")
    docker run --rm --network none -v "$pending:/invitation" "$python_image" python -c \
        'import os, secrets, sys; from pathlib import Path; p=Path("/invitation"); p.write_text(secrets.token_urlsafe(32)); os.chown(p,int(sys.argv[1]),999); p.chmod(0o640)' "$(id -u)"
    if ! retired=$(operator_file "$pending" identity identity \
        operator installer recover-account "$actor" fp_auth /enrollment/invitation); then
        rm -f "$pending"
        fail 'Identity refused recovery; nothing was changed.'
    fi
    # Record the retired subjects first, so a rerun after an interruption always completes the fp_auth step.
    for subject in $retired; do
        [[ "$subject" =~ ^[0-9a-f-]{36}$ ]] || fail 'Identity returned an unexpected credential subject.'
        grep -qx "$subject" "$state/retired-credentials" 2>/dev/null || printf '%s\n' "$subject" >>"$state/retired-credentials"
    done
    if [[ -s "$state/retired-credentials" ]]; then
        # shellcheck disable=SC2046
        operator fp-auth fp_auth operator retire-account $(cat "$state/retired-credentials") >/dev/null \
            || fail 'The account is contained, but its old credentials were not retired. Run recover-administrator again.'
    fi
    mv -f "$pending" "$FP_SECRETS_DIR/credentials/enrollment-invitation"
    cat <<EOF

The first administrator is contained: every session is revoked and the old password, authenticator, recovery
codes and passkeys no longer work. Give the owner this one-time recovery invitation privately. It expires in one
hour. They enroll in the Administrative Shell (https://$FP_ADMIN_HOST:$FP_ADMIN_PORT, "Use an enrollment invitation")
with a new password and authenticator, and receive new recovery codes:

  $(cat "$FP_SECRETS_DIR/credentials/enrollment-invitation")

If it expires, run recover-administrator again.
EOF
    ;;
  remove) remove_installation "${2:-}" ;;
  *) sed -n '2,4p' "$0" >&2; exit 2 ;;
esac
