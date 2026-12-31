#!/usr/bin/env bash
# Install and operate the complete native suite on Docker Compose, from a published release or a source checkout.
#
#   suite.sh install | update | rollback [--ignore-revocations] | start | stop | status | health | forward | backup [DIRECTORY]
#            | restore DIRECTORY --replace-data [--ignore-revocations]
#            | renew-enrollment | recover-administrator | reissue-certificates [--if-due] | renew-data-mark | mail-servers FILE
#            | files-external-storage FILE | contacts-migration FILE | contacts-migration-access on|off
#            | outside-access [mail-public-hosts on|off | files-external-storage on|off | calendar-subscriptions FILE|off
#              | calendar-subscriptions add|remove HOST | model-servers FILE|off]
#            | grant-administration APPLICATION
#            | update [--approve-input PLUGIN:egress|secret:NAME ...]
#            | sync-sources | remove [--delete-data] | build-images | mirror DIRECTORY [ARCH...]
#
# Configuration (environment, all optional):
#   FP_SOURCE        release: install this installer's own published release (the default of an installer unpacked
#                    by a release's install.sh); local: build this source checkout (the default, and only choice, in
#                    a clone)
#   FP_MIRROR        release only: install from a directory made by `suite.sh mirror`, or an HTTPS copy of one,
#                    contacting nothing else (air-gapped hosts)
#   FP_RELEASE_URL   release only: where the release's source tree is served   default: the official source URL
#   FP_IMAGE_REGISTRY  release only: a registry holding the release's images by digest  default ghcr.io/fuzzypeanut
#   FP_HOME          private installation directory      default ~/.local/share/fuzzypeanut
#   FP_PROJECT       Compose project name                 default fuzzypeanut
#   FP_ORGANIZATION  default organization identifier      default household
#   FP_ORGANIZATION_NAME  organization name people see    default Household
#   FP_ADMIN_NAME    first administrator's display name   default Administrator
#   FP_APP_HOST / FP_ADMIN_HOST   browser host names      default fp-app.localhost / fp-admin.localhost
#   FP_APP_PORT / FP_ADMIN_PORT   HTTPS ports             default 8443 / 8444
#   FP_BIND          listen address                       default 127.0.0.1 (loopback only)
#   FP_MAIL_PUBLIC_HOSTS=1        allow Mail to reach public IMAP/SMTP hosts (default: no outbound mail). Read at the first
#                                 install only, like the next one; afterwards outside-access changes both
#   FP_FILES_EXTERNAL_STORAGE=1   let Files reach the external storage an operator approves with files-external-storage
#                                 (default: no outbound storage traffic; INSTALL.md, "External storage for Files")
#   FP_CONTACTS_MIGRATION=1       let Contacts reach the import sources an operator approves with contacts-migration
#                                 (default: none). Read at the first install only; afterwards contacts-migration-access
#                                 changes it (INSTALL.md, "Direct imports into Contacts")
#   FP_CARGO_JOBS    parallel Rust compiler jobs          default 2 (Cargo caches are shared; see rust-build.awk)
#   FP_BUILD_CACHE   BuildKit cache backend for image builds, such as type=gha in GitHub Actions; each image
#                    reads and writes its own scope. Needs the containerd image store, like signing.        default none
#   FP_COMPONENT_DIR_CONTACTS, _FILES, _MAIL, _CALENDAR, _FP_AUTH  local only: build that application from this local checkout
#                    of its repository instead of the commit compat/suite.json pins (contributors; components.sh)
#   FP_TARGET        compose (default) or helm: the complete suite on a Restricted Kubernetes cluster (INSTALL.md,
#                    "Installing on Kubernetes with Helm"), with kubectl and helm on the PATH
#   FP_KUBE_CONTEXT  helm only: the kubeconfig context to install on       default: KUBECONFIG's current context;
#                    install records it with the cluster's identity, and later commands use only that cluster
#   FP_CTR           helm only: the node's containerd client, to load images    default "k3s ctr"
#   FP_POD_CIDR      helm only: the cluster's Pod address block                default 10.42.0.0/16 (K3s)
#   FP_IDENTITY      fp_auth (default): the bundled native sign-in service. oidc: an external OpenID Connect identity
#                    provider such as Keycloak instead, with no fp_auth workload, image or database (PRD 0041; INSTALL.md,
#                    "Using an external identity provider"). Fixed at installation. With oidc, also:
#   FP_OIDC_ISSUER   the provider's exact HTTPS issuer URL (its discovery document must name the same issuer)
#   FP_OIDC_CLIENT_ID  the client registered at the provider for both Shells' redirect URIs, which install prints
#   FP_OIDC_CLIENT_SECRET_FILE  that client's secret, for a confidential client                default: public client
#   FP_OIDC_EGRESS   the one approved IP address of the issuer's host; every provider connection is pinned to it
#   FP_OIDC_CA_FILE  the certificate authority of the provider's TLS certificate    default: the public web roots
#   FP_OIDC_STEP_UP_ACR  an acr value the provider must report for appointing an administrator (Compose) default: none
#   FP_COMPOSE_OVERRIDE  extra Compose file, for example explicit subnets on a host whose Docker address
#                    pools are exhausted; FP_MAIL_SUBNET, FP_CALENDAR_SUBNET, FP_FILES_EXTERNAL_SUBNET and
#                    FP_CONTACTS_MIGRATION_SUBNET give the egress networks their subnets. FP_MODELS_SUBNET does it for the
#                    first outside-access model-servers, which saves it
#
# Every stage records its completion under FP_HOME/state, so rerunning install after an interruption resumes and
# rerunning it on a finished installation changes nothing. Secrets stay in FP_HOME/runtime with private
# permissions; only the one-time enrollment invitation is ever printed.
#
# FP_SOURCE=release (PRD 0040 increment 4, release.sh): the installer fetches and verifies its own signed release,
# loads every image by digest and builds nothing; the seven applications come from the release's tree as the official
# local directory source (FP_HOME/runtime/sources/official), trusted by the index key and publisher key the installer
# carries; update hands over to the newer release's own installer, checked against its signed suite.json, and
# rollback returns with the earlier release's installer, kept in FP_HOME/installers. FP_SOURCE=local (PRD 0031
# increment 7): this checkout's builds are signed with the local org.fuzzypeanut
# publisher key, listed in an index signed with the local index key (FP_HOME/runtime/sources/local). Either way the
# platform fetches, verifies, provisions, enrolls and activates them exactly as a plugin an administrator installs in
# the Shell. FP_TARGET=helm takes either path (a release from PRD 0040 increment 5); on Kubernetes the local or
# official source is copied into the cluster's local-source volume (sync-sources).
set -euo pipefail
umask 077
[[ -z "${FP_MIRROR:-}" || ! -d "$FP_MIRROR" ]] || FP_MIRROR=$(cd "$FP_MIRROR" && pwd -P)
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
checkout=$PWD
installer=tools/installer
# A release bundle carries its release version; a clone does not.
if [[ -f "$installer/RELEASE" ]]; then fp_source=${FP_SOURCE:-release}; else fp_source=${FP_SOURCE:-local}; fi
case "$fp_source" in
  release) [[ -f "$installer/RELEASE" ]] || { echo 'This is a source checkout, which installs what it builds (FP_SOURCE=local). To install a published release, use its install.sh (INSTALL.md).' >&2; exit 2; } ;;
  local) [[ ! -f "$installer/RELEASE" ]] || { echo 'This installer belongs to a published release and has no source to build (FP_SOURCE=local needs a clone of the repository).' >&2; exit 2; } ;;
  *) echo 'FP_SOURCE must be release or local.' >&2; exit 2 ;;
esac
source_name=local
[[ "$fp_source" == local ]] || source_name=official
python_image=python@sha256:8ecf205d1da0963036b80808e1d91b2a92c6eb305ecf9e663b5b4934e33d0f1f
postgres_image=postgres@sha256:6ffe8a1f493d046f17c6ba72238347d9b9c63bf90d1dd385ecee394942eaf8bc

home=${FP_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/fuzzypeanut}
[[ "$home" == /* ]] || { echo 'FP_HOME must be an absolute path.' >&2; exit 2; }
export FP_SECRETS_DIR="$home/runtime"
state="$home/state"
project=${FP_PROJECT:-fuzzypeanut}
[[ "$project" =~ ^[a-z0-9][a-z0-9_-]{0,40}$ ]] || { echo 'FP_PROJECT must be a lowercase Compose project name.' >&2; exit 2; }
# The installation's settings are fixed by its first run; later commands read them back.
# PRD 0041: the identity provider is chosen once, at installation, and never switched in place.
requested_identity=${FP_IDENTITY:-}
requested_migration=${FP_CONTACTS_MIGRATION:-}
settings="$home/settings"
if [[ -f "$settings" ]]; then
    # Settings saved before these existed mean off, whatever the environment says.
    FP_CONTACTS_MIGRATION=0 FP_FILES_EXTERNAL_STORAGE=0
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
# Installations made before PRD 0041 use fp_auth.
FP_IDENTITY=${FP_IDENTITY:-fp_auth}
[[ "$FP_IDENTITY" =~ ^(fp_auth|oidc)$ ]] || { echo 'FP_IDENTITY must be fp_auth or oidc.' >&2; exit 2; }
[[ -z "$requested_identity" || "$requested_identity" == "$FP_IDENTITY" ]] || { echo "This installation uses \
FP_IDENTITY=$FP_IDENTITY; the identity provider cannot be switched in place (INSTALL.md, \"Using an external identity \
provider\"). Nothing was changed." >&2; exit 2; }
FP_CONTACTS_MIGRATION=${FP_CONTACTS_MIGRATION:-0}
[[ "$FP_CONTACTS_MIGRATION" =~ ^[01]$ ]] || { echo 'FP_CONTACTS_MIGRATION must be 0 or 1.' >&2; exit 2; }
[[ -z "$requested_migration" || "$requested_migration" == "$FP_CONTACTS_MIGRATION" ]] || { echo "This installation uses \
FP_CONTACTS_MIGRATION=$FP_CONTACTS_MIGRATION. Change it with suite.sh contacts-migration-access on|off. Nothing was \
changed." >&2; exit 2; }
[[ "$FP_TARGET" =~ ^(compose|helm)$ ]] || { echo 'FP_TARGET must be compose or helm.' >&2; exit 2; }
[[ "$FP_ORGANIZATION" =~ ^[a-z][a-z0-9-]{0,62}$ ]] || { echo 'FP_ORGANIZATION must be a lowercase identifier.' >&2; exit 2; }
for value in "$FP_APP_HOST" "$FP_ADMIN_HOST"; do
    [[ "$value" =~ ^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$ ]] || { echo "Invalid host name: $value" >&2; exit 2; }
done
for value in "$FP_APP_PORT" "$FP_ADMIN_PORT"; do
    [[ "$value" =~ ^[0-9]{2,5}$ ]] || { echo "Invalid port: $value" >&2; exit 2; }
done
FP_FILES_EXTERNAL_STORAGE=${FP_FILES_EXTERNAL_STORAGE:-0}
export FP_ORGANIZATION FP_APP_HOST FP_ADMIN_HOST FP_APP_PORT FP_ADMIN_PORT FP_BIND FP_MAIL_PUBLIC_HOSTS FP_FILES_EXTERNAL_STORAGE FP_TARGET FP_IDENTITY FP_POD_CIDR
export FP_OIDC_ISSUER=${FP_OIDC_ISSUER:-} FP_OIDC_CLIENT_ID=${FP_OIDC_CLIENT_ID:-} FP_OIDC_EGRESS=${FP_OIDC_EGRESS:-} FP_OIDC_STEP_UP_ACR=${FP_OIDC_STEP_UP_ACR:-}
export FP_OWNER_DEV_POSTGRES_CONFIG_DIR="$FP_SECRETS_DIR/postgres-config"
# What this installer installs: its release's version, or this checkout's revision.
installer_revision() {
    if [[ "$fp_source" == release ]]; then cat "$installer/RELEASE"; else git -C "$checkout" rev-parse --short=12 HEAD; fi
}
export FP_SUITE_TAG=${FP_SUITE_TAG:-$(cat "$home/tag" 2>/dev/null || installer_revision)}
export FP_CONNECTED_ID FP_POSTGRES_ID FP_SERVICES_ID FP_DOCKER_GROUP
FP_DOCKER_GROUP=$(stat -c '%g' /var/run/docker.sock 2>/dev/null || echo 0)
FP_CONNECTED_ID=$(docker network inspect "${project}_connected" --format '{{.Id}}' 2>/dev/null || printf '%064d' 0)
# Applications that call each other reach the Gateway's private listener there (PRD 0100).
FP_SERVICES_ID=$(docker network inspect "${project}_services" --format '{{.Id}}' 2>/dev/null || printf '%064d' 0)
# The controller runs controller-owned migrations on the PostgreSQL network (PRD 0031).
FP_POSTGRES_ID=$(docker network inspect "${project}_postgres" --format '{{.Id}}' 2>/dev/null || printf '%064d' 0)

# Install order: capability providers before their consumers.
apps=(contacts files documents spreadsheets presentations mail calendar)
# shellcheck source=tools/installer/components.sh
source "$installer/components.sh"
# The sign-in services (PRD 0041): fp_auth's two instances, one per Shell origin, or the OIDC adapter's, which replace
# them with FP_IDENTITY=oidc. auth_image is the image they run, auth_db their database and provider_key the Identity
# proof key they sign with.
if [[ "$FP_IDENTITY" == oidc ]]; then
    auth_services=(oidc-app oidc-admin) auth_image=oidc-wrapper auth_db=oidc_wrapper provider_key=fp.oidc.provider
else
    auth_services=(fp-auth admin-auth) auth_image=fp-auth auth_db=fp_auth provider_key=fp.local.provider
fi
platform=(postgres identity "${auth_services[@]}" authorization audit registry fetcher app admin controller activator storage)

say() { printf '==> %s\n' "$*"; }
fail() { printf 'Error: %s\n' "$*" >&2; exit 1; }
done_stage() { [[ -f "$state/$1" ]]; }
mark() { mkdir -p "$(dirname "$state/$1")"; printf '%s\n' "${2:-done}" >"$state/$1"; }
# FP_IDENTITY=oidc runs the OIDC adapters (oidc.compose.yaml); fp-auth and admin-auth are then never created.
auth_overlay=
if [[ "$FP_IDENTITY" == oidc ]]; then auth_overlay=$installer/oidc.compose.yaml; fi
# Tells applications that older data was put back (PRD 0103), which the data itself cannot say. It is outside of what a
# backup holds. Every restore makes a new one before it touches the data, so that an interrupted one cannot start old
# data with the old mark.
data_mark() { cat "$home/data-mark" 2>/dev/null || true; }
new_data_mark() {
    od -An -N32 -tx1 /dev/urandom | tr -d ' \n' >"$home/data-mark.partial"
    [[ "$(cat "$home/data-mark.partial")" =~ ^[0-9a-f]{64}$ ]] || fail 'The mark of the data could not be made.'
    mv "$home/data-mark.partial" "$home/data-mark"
    sync "$home/data-mark" "$home"
    # On Helm, the Pod templates rendered before have the old one.
    rm -f "$home"/.rendered-*
}
# Every start, on either target: an installation that has none yet gets one.
keep_data_mark() { [[ -s "$home/data-mark" ]] || new_data_mark; }
dc() (
    local pinned=() images=''
    # Whatever command recreates Authorization gives it the same mark.
    FP_DATA_MARK=$(data_mark) && export FP_DATA_MARK
    if [[ "$fp_source" == release ]]; then
        images=$(mktemp "$home/.compose-images.XXXXXXXX") || exit 1
        trap 'rm -f -- "$images"' EXIT
        release_compose_images <"$home/verified-plan/plan.json" >"$images" || fail 'Cannot resolve the verified Compose images.'
        pinned=(-f "$images")
    fi
    # Docker refuses a CPU limit above the host's CPUs.
    if [[ -z "${FP_POSTGRES_CPUS:-}" && "$(docker info --format '{{.NCPU}}')" == 1 ]]; then export FP_POSTGRES_CPUS=1; fi
    docker compose --progress quiet -p "$project" -f components/deploy/compose.yaml -f components/deploy/owner-dev.compose.yaml \
        -f components/deploy/owner-dev-sharing.compose.yaml -f "$installer/compose.yaml" \
        ${auth_overlay:+-f "$auth_overlay"} \
        ${FP_COMPOSE_OVERRIDE:+-f "$FP_COMPOSE_OVERRIDE"} "${pinned[@]}" "$@"
)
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
# Saves NAME=VALUE in the installation's settings, replacing or adding that one line.
save_setting() {
    { sed "/^$1=/d" "$settings" && printf '%s=%q\n' "$1" "$2"; } >"$settings.partial"
    chmod --reference="$settings" "$settings.partial"
    mv "$settings.partial" "$settings"
    printf -v "$1" '%s' "$2"
}
# egress_network APP NAME OPEN SUBNET: Compose: the network of an egress profile of APP, internal unless OPEN is 1. A
# network of the other kind is replaced. APP's container is removed with it, because the controller refuses a kept
# container whose networks differ from the approved ones; reconciling creates it again.
egress_network() {
    local app=$1 name="${project}_$2" open=$3 subnet=$4 internal=true host='' other options=()
    if [[ "$open" == 1 ]]; then internal=false; else options=(--internal); fi
    [[ "$(docker network inspect "$name" --format '{{.Internal}}' 2>/dev/null)" != "$internal" ]] || return 0
    [[ ! -f "$state/workload-$app" ]] || host=$(sed -n 2p "$state/workload-$app")
    if docker network inspect "$name" >/dev/null 2>&1; then
        other=$(docker network inspect "$name" --format '{{range .Containers}}{{println .Name}}{{end}}' | grep -vx "$host" | grep . || true)
        [[ -z "$other" ]] || fail "Another container uses the network $name: $other. Stop it, then run the same command again."
        stop_workload "$app"
    fi
    # Also after an interruption between the two: the container may still name the earlier network.
    if [[ -n "$host" ]] && docker inspect "$host" --format '{{json .NetworkSettings.Networks}}' 2>/dev/null |
        jq -e --arg name "$name" 'has($name)' >/dev/null; then
        docker rm -f "$host" >/dev/null
    fi
    if docker network inspect "$name" >/dev/null 2>&1; then docker network rm "$name" >/dev/null; fi
    [[ -z "$subnet" ]] || options+=(--subnet "$subnet")
    docker network create "${options[@]}" --label "com.fuzzypeanut.installation=$project" "$name" >/dev/null
}
# These networks have no member until their applications run, so Compose would not create them. All are internal unless
# the operator allowed the access at the first install, with contacts-migration-access or with outside-access.
egress_networks() {
    egress_network mail mail "$FP_MAIL_PUBLIC_HOSTS" "${FP_MAIL_SUBNET:-}"
    egress_network calendar calendar "$(calendar_subscriptions_open)" "${FP_CALENDAR_SUBNET:-}"
    egress_network files files-external "$FP_FILES_EXTERNAL_STORAGE" "${FP_FILES_EXTERNAL_SUBNET:-}"
    egress_network contacts contacts-migration "$FP_CONTACTS_MIGRATION" "${FP_CONTACTS_MIGRATION_SUBNET:-}"
    # AI is optional: an installation without it needs no address range for it.
    if model_servers_used; then egress_network ai models "$(model_servers_open)" "${FP_MODELS_SUBNET:-}"; fi
}
# Whether the operator ever listed model servers. Only then does the network of the AI plugin exist.
model_servers_used() { [[ -f "$state/model-servers.json" ]]; }
# model_network_free OPEN: Compose: ends without a change if somebody else uses the network of the AI plugin. A plugin of
# another publisher would keep the earlier list, and no network with a member can be opened or closed.
model_network_free() {
    local host='' others plugins
    [[ ! -f "$state/workload-ai" ]] || host=$(sed -n 2p "$state/workload-ai")
    plugins=$(docker ps -a --filter "network=${project}_models" --filter label=fuzzypeanut.io/execution --format '{{.Names}}') ||
        fail 'Docker did not answer. Nothing was changed.'
    plugins=$(grep -vxF "$host" <<<"$plugins" | grep . || true)
    [[ -z "$plugins" ]] || fail "Another plugin, or an earlier version of AI that is still ending, uses the model servers (container ${plugins//$'\n'/, }). Try again in a moment. If it stays, disable it in the Administrative Shell, \
run this command again, then enable it. Nothing was changed."
    [[ "$(docker network inspect "${project}_models" --format '{{.Internal}}' 2>/dev/null)" == "$([[ "$1" == 1 ]] && echo true || echo false)" ]] || return 0
    others=$(docker network inspect "${project}_models" --format '{{range .Containers}}{{println .Name}}{{end}}' | grep -vxF "$host" | grep . || true)
    [[ -z "$others" ]] || fail "The network ${project}_models must be replaced, but another container uses it: ${others//$'\n'/, }. Disconnect it, \
then run this command again. Nothing was changed."
}
# Whether the operator allowed the AI plugin any server with outside-access, kept as {public, servers: [{host, port, cidrs}]}.
model_servers_open() {
    if [[ -s "$state/model-servers.json" ]] && jq -e '.public or .servers != []' "$state/model-servers.json" >/dev/null; then echo 1; else echo 0; fi
}
# The calendar servers approved with outside-access, as [{origin, cidr, ports}]. Without any, Calendar's network is closed.
calendar_subscriptions_open() {
    if [[ -s "$state/calendar-subscriptions.json" && "$(cat "$state/calendar-subscriptions.json")" != '[]' ]]; then echo 1; else echo 0; fi
}
# Whether the installation Contacts runs has both import inputs approved, as the controller sees it.
contacts_migration_approved() {
    local fence request handoff
    { read -r fence; read -r _; read -r request; } <"$state/workload-contacts"
    handoff=$(controller inspect-handoff "$fp_target" "$FP_ORGANIZATION" "$request" "$fence") ||
        fail 'The platform did not answer. Nothing was changed.'
    jq -e '
        .inputs.egress["contacts-migration"] == "contacts-migration" and
        .inputs.secrets["contacts-migration-oauth"] == "operator"' <<<"$handoff" >/dev/null
}
# Starts APP again with its current inputs and network.
start_application() {
    local fence host request
    { read -r fence; read -r host; read -r request; } <"$state/workload-$1"
    sync_inputs
    reconcile_connected "$request" "$fence" ||
        fail "${1^} did not restart, but the change is saved. Run the same command again."
    workload_ready "$host" || fail "${1^} did not become ready. See suite.sh status."
}
# Gives the running installation the network access that the settings and approvals name now. APP is the application
# concerned.
apply_outside_access() {
    if [[ "$fp_target" == kubernetes ]]; then
        release true
        # Also for a disabled application, which reads them when an administrator enables it.
        sync_inputs
        # A new Pod, so that a connection opened before does not outlive the policy.
        stop_workload "$1"
    else
        # The container goes first, also when only its inputs changed.
        stop_workload "$1"
        egress_networks
        approve_inputs
        refresh_controller
        hold_repairs
    fi
}
# The address of HOST as this machine finds it now, IPv4 if there is one.
server_address() {
    local found
    found=$(getent ahostsv4 "$1" || getent ahostsv6 "$1") || return
    awk 'NR == 1 {print $1}' <<<"$found"
}
show_outside_access() {
    on_off() { if [[ "$1" == 1 ]]; then echo on; else echo off; fi; }
    printf '%-24s %s\n' mail-public-hosts "$(on_off "$FP_MAIL_PUBLIC_HOSTS")" \
        files-external-storage "$(on_off "$FP_FILES_EXTERNAL_STORAGE")" \
        calendar-subscriptions "$([[ "$(calendar_subscriptions_open)" == 0 ]] && echo off ||
            jq -r '[.[] | "\(.origin) (\(.cidr | split("/")[0]))"] | join(", ")' "$state/calendar-subscriptions.json")" \
        model-servers "$([[ "$(model_servers_open)" == 0 ]] && echo off ||
            jq -r '[(if .public then "public hosts" else empty end), (.servers[] | "\(.host):\(.port)")] | join(", ")' "$state/model-servers.json")"
    echo "Contacts' import sources: $(on_off "$FP_CONTACTS_MIGRATION") (contacts-migration-access)"
}
certificates() {
    docker run --rm --network none -v "$FP_SECRETS_DIR:/owner" -v "$checkout/$installer/certificates.py:/certificates.py:ro" \
        "$python_image" python -B /certificates.py "$@"
}
# Certificates last 90 days. Every start, update and restore renews them once they have less than this many days left,
# also after they have expired: services refuse each other then, for example when the suite was off for a long time or
# a backup is old. Meanwhile the commands an administrator runs, and the Administrative Shell, name the renewal.
certificate_days=35
# renew_due_certificates [stop]: with stop, services may be running. They read their certificate only when they start, so
# they stop first; interrupted afterwards, the suite is stopped and a start continues.
renew_due_certificates() {
    ! no_certificate_due "$certificate_days" || return 0
    say "Certificates have expired or expire within $certificate_days days. Renewing them" >&2
    if [[ "${1:-}" == stop ]]; then quiesce; fi
    certificates reissue "$certificate_days" && return
    # Those that are left are still from the same authorities, so the suite works with them until the first one ends.
    certificates check 0 >/dev/null ||
        fail 'A certificate has expired and could not be renewed, so the services cannot start. Repair the cause named above, then run the same command again.'
    echo 'Warning: the certificates could not be renewed. The suite starts with those it has.' >&2
}
# no_certificate_due DAYS: fails if one is due. Ends the command, before it stops anything, if they cannot be renewed.
no_certificate_due() {
    local status=0
    certificates check "$1" >/dev/null || status=$?
    ((status < 2)) || fail 'The certificates cannot be checked. Nothing was changed.'
    return "$status"
}
# Tells the administrative Gateway when the certificates expire. A Gateway of an earlier release refuses a setting that it
# does not know, so only this installer's own Gateway is told for the first time.
announce_certificates() {
    local first=()
    [[ "$(installer_revision)" != "$FP_SUITE_TAG" ]] || first=(new)
    certificates announce "${first[@]}"
}
certificate_warning() {
    local listed
    listed=$(certificates check "$certificate_days") ||
        echo "Warning: a certificate expires within $certificate_days days. Run: bash tools/installer/suite.sh reissue-certificates" >&2
    # Certificates that the operator put in place are only named.
    awk -v days="$certificate_days" '/yours to renew$/ && ($1 == "?" || $1 + 0 < days) {
        print "Warning: a certificate of your own needs attention:" $0 }' <<<"$listed" >&2
}
# The platform publisher reads standard input for install-index.
publisher() {
    docker run --rm -i --network none -v "$FP_SECRETS_DIR:/owner" \
        -v "$checkout/$installer/publish.py:/publish.py:ro" "$python_image" python -B /publish.py "$@"
}
fp_target=compose
controller() { dc exec -T controller /usr/local/bin/fp-deployment-controller "$@"; }
controller_hold() { dc exec -T controller /usr/local/bin/fp-deployment-controller hold-repairs; }
# The controller starts the workload of an active application again when it is missing. Not while this command works: it
# may have stopped the workload on purpose, and starts it itself. The hold lasts until this process ends or its
# controller does, so a new controller needs a new one. Without a controller, or with one of an earlier revision, there
# is nothing to hold. An attempt that is under way ends first. Commands that stop everything take no hold: they stop
# the controller itself first (stop_applications, quiesce), whatever state it is in.
repair_hold=
hold_repairs() {
    local answer pid
    [[ -d "$state" ]] || return 0
    [[ -z "$repair_hold" ]] || exec {repair_hold}>&-
    answer=$(mktemp)
    exec {repair_hold}> >(controller_hold >"$answer" 2>/dev/null)
    pid=$!
    for _ in $(seq 1 300); do
        [[ ! -s "$answer" ]] && kill -0 "$pid" 2>/dev/null || break
        sleep 0.2
    done
    if [[ ! -s "$answer" ]] && kill -0 "$pid" 2>/dev/null; then
        echo 'Warning: the deployment controller did not answer within a minute. It may be starting a missing application again at the same time as this command.' >&2
    fi
    rm -f "$answer"
}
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
# Kubernetes-only steps (tools/installer/kubernetes.sh): loading images into the cluster's node and naming each
# under the reference its signed release approves, copying local sources into the cluster, keeping the controller's
# generated secrets and the package store (both held only in the cluster) in backups, and refreshing workload keys
# the controller rotated. The Compose controller loads
# images itself and reads FP_HOME/runtime/sources and the application inputs directly.
import_images() { :; }
sync_secrets() { :; }
prepare_image() { :; }
secure_sources() { :; }
archive_cluster() { :; }
archive_packages() { :; }
restore_cluster() { :; }
platform_logs() { dc logs --tail 30 "$@" >&2 || true; }
# Compose records a started container as running at once; Kubernetes records it once its Pod is ready.
observe_running() { :; }
# Package blobs are read by the Registry and Shell (group 999) and by no other user; the fetcher (group 999) adds
# the blobs it verifies.
secure_packages() {
    docker run --rm --network none -v "$FP_SECRETS_DIR/packages:/packages" --entrypoint sh "$postgres_image" -ec \
        'chown -R "$1:999" /packages; chmod 0770 /packages; find /packages -type f -exec chmod 0440 {} +' sh "$(id -u)"
}
# The engine's architecture, as the Registry names it (amd64 or arm64).
architecture() { docker version --format '{{.Server.Arch}}'; }
workload_host() { printf 'fp-%s' "$(printf '%s' "$(printf '%s' "$1/$2/$3" | sha256sum | cut -c1-32)/api" | sha256sum | cut -c1-32)"; }

# What an installation's tag, or an installer's RELEASE, says it is: a development or stable release, or a build of a
# source revision.
release_kind() {
    if [[ "$1" =~ ^[0-9]+\.[0-9]+\.[0-9]+-dev\.[0-9]+$ ]]; then echo development
    elif [[ "$1" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then echo stable
    else echo source; fi
}
# Fails when FP_HOME holds an installation, finished or not, that is not of this release installer's channel (PRD 0095
# R-4). Only release_update moves one to the other channel, from development to stable (R-11).
refuse_other_channel() {
    local tag own found
    [[ -f "$home/tag" ]] || return 0
    tag=$(cat "$home/tag")
    own=$(release_kind "$(cat "$installer/RELEASE")")
    found=$(release_kind "$tag")
    [[ "$found" != "$own" ]] || return 0
    [[ "$found" != source ]] ||
        fail "Refused: this installation was built from source revision $tag, and this installer handles only $own releases. Nothing was changed."
    fail "Refused: this installation runs the $found release $tag, and this installer handles only $own releases. Nothing was changed."
}
# What a release installer knows from its signed bundle, checked on both targets before anything is written.
release_preflight() {
    local engine
    engine=$(architecture 2>/dev/null) ||
        fail 'Docker Engine is required, and this account must be able to use it. See INSTALL.md, Prerequisites. Nothing was changed.'
    [[ ",$(cat "$installer/ARCHITECTURES")," == *",$engine,"* ]] ||
        fail 'Refused: Linux AMD64 (x86-64) only; ARM64 is not supported yet. Nothing was changed.'
    [[ "$1" != install ]] || refuse_other_channel
}

preflight() {
    command -v docker >/dev/null || fail 'Docker Engine is required. See INSTALL.md, Prerequisites.'
    docker compose version >/dev/null 2>&1 || fail 'The Docker Compose plugin is required.'
    local tools=(jq sha256sum stat tar)
    if [[ "$fp_source" == local ]]; then tools+=(git); elif [[ ! -d "${FP_MIRROR:-}" ]]; then tools+=(curl); fi
    for tool in "${tools[@]}"; do command -v "$tool" >/dev/null || fail "$tool is required on the host."; done
    docker info >/dev/null 2>&1 || fail 'This account cannot use the Docker daemon.'
    # Images built by BuildKit are OCI indexes; verifying their platform manifest needs Engine API 1.48 (Docker 28).
    [[ "$(docker version --format '{{.Server.Version}}' | cut -d. -f1)" -ge 28 ]] 2>/dev/null ||
        fail 'Docker Engine 28 or later is required.'
    [[ "$(docker version --format '{{.Server.Os}}/{{.Server.Arch}}')" =~ ^linux/(amd64|arm64)$ ]] ||
        fail 'This installer supports Linux AMD64 and ARM64 hosts.'
    docker info --format '{{json .DriverStatus}}' | grep -q 'io.containerd.snapshotter' ||
        fail "Docker must use the containerd image store, which keeps image digests for signing. See INSTALL.md, Prerequisites."
}

# PRD 0041: with FP_IDENTITY=oidc, check the operator's identity provider inputs and its discovery document (identity.py)
# before install changes anything. The client secret and CA are copied into the installation by initialize.
identity_preflight() {
    [[ "$FP_IDENTITY" == oidc ]] || return 0
    local name mounts=() ca=()
    for name in FP_OIDC_ISSUER FP_OIDC_CLIENT_ID FP_OIDC_EGRESS; do
        [[ -n "${!name:-}" ]] || fail "FP_IDENTITY=oidc needs $name (INSTALL.md, \"Using an external identity provider\"). Nothing was changed."
    done
    [[ "$fp_source" == local ]] || fail 'FP_IDENTITY=oidc is not available yet for an installation made from a published release, which does not carry the OIDC adapter image; install from a clone (FP_SOURCE=local). Nothing was changed.'
    for name in FP_OIDC_CLIENT_SECRET_FILE FP_OIDC_CA_FILE; do
        [[ -z "${!name:-}" || ( "${!name}" == /* && -f "${!name}" && -r "${!name}" ) ]] ||
            fail "$name must name a readable file by its absolute path. Nothing was changed."
    done
    if [[ -n "${FP_OIDC_CA_FILE:-}" ]]; then mounts+=(-v "$FP_OIDC_CA_FILE:/ca.pem:ro"); ca=(/ca.pem); fi
    docker run --rm --read-only "${mounts[@]}" -v "$checkout/$installer/identity.py:/identity.py:ro" "$python_image" \
        python -B /identity.py "$FP_OIDC_ISSUER" "$FP_OIDC_CLIENT_ID" "$FP_OIDC_EGRESS" "${ca[@]}" >&2 ||
        fail 'The identity provider failed preflight. Nothing was changed.'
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

build_pinned_image() {
    local app=$1 source override="FP_COMPONENT_DIR_${1^^}" labels=()
    override=${override//-/_}
    source=$(component_source "$app") || fail "The source of $app is not available."
    if [[ -z "${!override:-}" ]]; then
        printf '    %s from %s at %s (compat/suite.json)\n' "$app" "$(component_pin "$app" repository)" \
            "$(component_pin "$app" commit)"
        labels=(--label "org.opencontainers.image.source=$(component_pin "$app" repository)"
            --label "org.opencontainers.image.revision=$(component_pin "$app" commit)")
    fi
    build "fuzzypeanut-$app:$FP_SUITE_TAG" "$source/Dockerfile" "$source" "${labels[@]}"
    if [[ ${2:-} == web ]]; then
        build "fuzzypeanut-$app-web:$FP_SUITE_TAG" "$source/Web.Dockerfile" "$source"
    fi
}

build_images() {
    say "Building images $FP_SUITE_TAG (Rust jobs: ${FP_CARGO_JOBS:-2}; the first build takes a while)"
    local component app
    if [[ "$auth_image" == oidc-wrapper ]]; then
        build "fuzzypeanut-$auth_image:$FP_SUITE_TAG" "components/$auth_image/Dockerfile" "components/$auth_image"
    else
        build_pinned_image "$auth_image"
    fi
    for component in identity authorization audit gateway deployment-controller object-storage; do
        build "fuzzypeanut-$component:$FP_SUITE_TAG" "components/$component/Dockerfile" "components/$component"
    done
    build "fuzzypeanut-registry:$FP_SUITE_TAG" components/registry/Dockerfile .
    build "fuzzypeanut-shell:$FP_SUITE_TAG" components/shell/Dockerfile . --build-arg "FP_GATEWAY_IMAGE=fuzzypeanut-gateway:$FP_SUITE_TAG"
    for app in "${apps[@]}"; do
        build_pinned_image "$app" web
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
        # FP_IDENTITY=oidc: the adapters' profile catalog, with the client secret and CA the operator supplied.
        local inputs=()
        [[ -z "${FP_OIDC_CLIENT_SECRET_FILE:-}" ]] || inputs+=(-v "$FP_OIDC_CLIENT_SECRET_FILE:/oidc-input/client-secret:ro")
        [[ -z "${FP_OIDC_CA_FILE:-}" ]] || inputs+=(-v "$FP_OIDC_CA_FILE:/oidc-input/ca.pem:ro")
        docker run --rm --network none -e FP_BOOTSTRAP_GATEWAY_CLIENT=1 -e FP_APP_HOST -e FP_ADMIN_HOST -e FP_TARGET \
            -e FP_APP_PORT -e FP_ADMIN_PORT -e FP_IDENTITY -e FP_OIDC_ISSUER -e FP_OIDC_CLIENT_ID -e FP_OIDC_EGRESS \
            "${inputs[@]}" -v "$home/.runtime:/owner" \
            -v "$checkout/components/deploy/owner-dev-secrets.py:/generate.py:ro" "$python_image" \
            python /generate.py "$(id -u)" "$(id -g)"
        mv "$home/.runtime" "$FP_SECRETS_DIR"
    fi
    install -d -m 700 "$FP_OWNER_DEV_POSTGRES_CONFIG_DIR"
    for file in postgresql.conf pg_hba.conf provision-db.sh provision-provisioner.sh; do
        [[ -f "$FP_OWNER_DEV_POSTGRES_CONFIG_DIR/$file" ]] ||
            install -m 640 "components/deploy/helm/fuzzypeanut/$file" "$FP_OWNER_DEV_POSTGRES_CONFIG_DIR/$file"
    done
    # PostgreSQL (uid 999) reads its configuration; other users do not.
    docker run --rm --network none -v "$FP_OWNER_DEV_POSTGRES_CONFIG_DIR:/config" --entrypoint chown "$postgres_image" \
        -R "$(id -u):999" /config
    mkdir -p "$FP_SECRETS_DIR/application-inputs" "$FP_SECRETS_DIR/packages" "$FP_SECRETS_DIR/workload-credentials"
    # A release installation trusts the release publisher key for org.fuzzypeanut; a checkout its local key.
    if [[ "$fp_source" == release ]]; then release_py trust; else configure publisher; fi
    configure storage
    configure broker
    # The controller provisions each application's database as fp_provisioner (PRD 0031 D-1).
    configure provisioner
    index_fingerprint
}

# Records the fingerprint of the index key this installer trusts for its source: the release's committed index key,
# or the installation's local index key. update records it again, so a new index key reaches the platform (R-11).
index_fingerprint() {
    if [[ "$fp_source" == release ]]; then
        jq -er .source.indexKeyFingerprint "$official" >"$state/index-fingerprint"
    else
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
    # The applications' databases are provisioned by the controller when each is installed from the source.
    provision identity "$auth_db" authorization audit registry
    provision_provisioner
    operator identity identity migrate >/dev/null
    say "Identity database migrated" >&2
    operator "${auth_services[0]}" "$auth_db" migrate >/dev/null
    operator authorization authorization migrate >/dev/null
    operator audit audit migrate >/dev/null
    registry migrate >/dev/null
}

# One-time platform enrollment: workload keys, the native credential provider, the first administrator account,
# its one-time invitation and the Registry's controller keys.
bootstrap() {
    say 'Admitting platform keys and creating the first administrator invitation'
    local key actor
    if ! done_stage platform-keys; then
        # owner-controller admits the keys of the workloads the controller enrolls (PRD 0031 increment 3).
        for key in owner-app owner-admin owner-accounts "$provider_key" fp.authorization owner-controller; do
            operator identity identity workload-key admit installer "$key" "/bootstrap/$key.pub" >/dev/null
        done
        for key in owner-app owner-admin owner-delegate; do
            operator authorization authorization workload-key admit installer "$key" "/bootstrap/$key.pub" >/dev/null
        done
        for key in owner-admin owner-controller; do
            operator audit audit workload-key admit installer "$key" "/bootstrap/$key.pub" >/dev/null
        done
        if [[ "$FP_IDENTITY" == oidc ]]; then
            operator identity identity operator installer add-provider oidc "$FP_OIDC_ISSUER" "$provider_key" >/dev/null
        else
            operator identity identity operator installer add-provider fp_auth urn:fp:auth:local fp.local.provider >/dev/null
        fi
        operator identity identity operator installer enable-provider "$FP_IDENTITY" >/dev/null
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
            operator installer bootstrap-enrollment "$actor" "$FP_IDENTITY" /enrollment/invitation >/dev/null
        mark enrollment
    fi
    if ! done_stage registry-keys; then
        for key in owner-app owner-admin; do
            registry controller-key admit-gateway "$key" "$FP_ORGANIZATION" default "/bootstrap/$key.pub" --resume >/dev/null
        done
        say "Gateway keys admitted to the Registry" >&2
        registry controller-key admit-admin owner-registry "$FP_ORGANIZATION" default /bootstrap/owner-registry.pub --resume >/dev/null
        registry controller-key admit owner-controller "$FP_ORGANIZATION" default /bootstrap/owner-controller.pub --resume >/dev/null
        registry controller-key admit-activator owner-activator "$FP_ORGANIZATION" default /bootstrap/owner-activator.pub --resume >/dev/null
        registry trust 0 /bootstrap/publisher-trust.json --resume >/dev/null
        mark registry-keys
    fi
}

upgrade_sign_in_policy() {
    done_stage server-sign-in-policy && return 0
    docker run --rm --network none -v "$FP_SECRETS_DIR:/owner" \
        -v "$checkout/components/deploy/owner-dev-secrets.py:/generate.py:ro" "$python_image" python -B /generate.py upgrade-sign-in-policy
    mark server-sign-in-policy
}

start_platform() {
    keep_data_mark
    renew_due_certificates stop
    upgrade_sign_in_policy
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
    # Authorization writes the records about grants between applications (PRD 0100) since a later release.
    if ! done_stage audit-writers-authorization; then
        dc up -d --wait postgres >/dev/null
        operator audit audit workload-key admit installer owner-authorization-audit /bootstrap/owner-authorization-audit.pub >/dev/null
        mark audit-writers-authorization
    fi
    if ! done_stage audit-settings-history; then
        dc up -d --wait postgres >/dev/null
        operator audit audit workload-key admit installer owner-app /bootstrap/owner-app.pub >/dev/null
        mark audit-settings-history
    fi
    # Authorization trusts the controller to bind each workload it enrolls to its plugin for the sharing directory
    # (issue #125), in a new installation and in one created before that.
    configure authorization-controller
    # The Registry reports to Authorization what happens to a plugin's permissions (PRD 0102). Until Authorization
    # admits this key, a plugin that was uninstalled cannot be installed again.
    configure permission-events
    configure settings-gateway
    configure services-gateway
    announce_certificates
    if ! done_stage authorization-controller; then
        dc up -d --wait postgres >/dev/null
        operator authorization authorization workload-key admit installer owner-controller /bootstrap/owner-controller.pub >/dev/null
        mark authorization-controller
    fi
    if ! done_stage services-gateway; then
        dc up -d --wait postgres >/dev/null
        operator authorization authorization workload-key admit installer owner-services /bootstrap/owner-services.pub >/dev/null
        mark services-gateway
    fi
    if ! done_stage permission-events; then
        dc up -d --wait postgres >/dev/null
        operator authorization authorization workload-key admit installer owner-registry-authorization \
            /bootstrap/owner-registry-authorization.pub >/dev/null
        mark permission-events
    fi
    if ! done_stage storage-volume; then
        # The provider runs as 999:999 and serves one bucket from its private volume.
        dc create storage >/dev/null 2>&1
        docker run --rm --network none -v "${project}_storage-data:/data" --entrypoint sh "$postgres_image" -ec \
            'mkdir -p /data/fuzzypeanut-files && chown 999:999 /data /data/fuzzypeanut-files && chmod 0700 /data'
        mark storage-volume
    fi
    egress_networks
    # An installation made by an earlier release receives the Identity scopes this release grants.
    docker run --rm --network none -v "$FP_SECRETS_DIR:/owner" \
        -v "$checkout/components/deploy/owner-dev-secrets.py:/generate.py:ro" "$python_image" python -B /generate.py upgrade-trust
    dc up -d --wait "${platform[@]}" >/dev/null
    FP_CONNECTED_ID=$(docker network inspect "${project}_connected" --format '{{.Id}}')
    FP_POSTGRES_ID=$(docker network inspect "${project}_postgres" --format '{{.Id}}')
    FP_SERVICES_ID=$(docker network inspect "${project}_services" --format '{{.Id}}')
    # Egress profiles name networks by ID, and a restore or a recreated network changes IDs. Derive them from the
    # current networks on every start; the controller also needs the connected network's ID.
    approve_inputs
    refresh_controller
    hold_repairs
    platform_ready
}

# A restarted service accepts connections before it can serve. Wait until Identity, Authorization and both sign-in
# services answer /health/ready (their database works) so nothing that follows, such as enrollment, races their startup.
# The check runs in Python with the CA file, the seconds to wait and the service names as its arguments.
ready_check='
import ssl, sys, time, urllib.request
context = ssl.create_default_context(cafile=sys.argv[1])
pending, deadline = sys.argv[3:], time.monotonic() + int(sys.argv[2])
while pending and time.monotonic() < deadline:
    for name in list(pending):
        try:
            with urllib.request.urlopen(f"https://{name}:8443/health/ready", context=context, timeout=5) as reply:
                if reply.status == 200: pending.remove(name)
        except OSError:
            pass
    if pending: time.sleep(2)
sys.exit(("not ready: " + " ".join(pending)) if pending else 0)'
# platform_ready [SECONDS]: how long to wait, 180 by default.
platform_ready() {
    docker run --rm --network "${project}_postgres" -v "$FP_SECRETS_DIR/operator/ca.crt:/ca.crt:ro" "$python_image" \
        python -B -c "$ready_check" /ca.crt "${1:-180}" identity authorization "${auth_services[@]}" >&2 ||
        fail 'Identity, Authorization or a sign-in service is not ready. See suite.sh status.'
}

approve_inputs() {
    configure approvals "$FP_ORGANIZATION" "$(docker network inspect "${project}_mail" --format '{{.Id}}')" \
        "$(docker network inspect "${project}_storage" --format '{{.Id}}')" \
        "$(docker network inspect "${project}_calendar" --format '{{.Id}}')" \
        "$(docker network inspect "${project}_files-external" --format '{{.Id}}')" \
        "$(docker network inspect "${project}_contacts-migration" --format '{{.Id}}')" \
        "$(! model_servers_used || docker network inspect "${project}_models" --format '{{.Id}}')"
}

# The installation's local directory source (PRD 0031 increment 7). Signs APP's build with the local
# org.fuzzypeanut publisher key and moves its verified blobs into FP_HOME/runtime/sources/local. A killed run leaves only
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
    publish_component "$app" "$(source_version "$app")" "$image" "$(architecture)" \
        "$FP_SECRETS_DIR" "$FP_SECRETS_DIR/ca/publisher.key" org.fuzzypeanut.fixture-key
    rm -rf "$incoming"
    mark "published/$app" "$(source_version "$app") $image"
}

# Publish a local version once. Rebuilding the same source can change the image index digest. Replacing a
# signed version with those bytes would make an unchanged consumer impossible to reinstall (VERSION_CONFLICT).
# Equal serials are accepted, so a rerun after an interruption between signing and recording re-signs harmlessly.
publish() {
    say 'Publishing the seven applications to the local source'
    local app version image digest serial=0 recorded='' signer='' key plan=${1:-} original
    for app in "${apps[@]}"; do
        if [[ -n "$plan" ]]; then
            version=$(source_version "$app")
            original=$(jq -r --arg plugin "org.fuzzypeanut.$app" --arg version "$version" '
                .retire[] | select(.pluginId == $plugin and .version == $version and .source == "local") |
                .manifestDigest // empty' <<<"$plan")
            if [[ -n "$original" ]]; then
                image=$(publisher retain "$app" "$version" "$original" "$(architecture)" "$(id -u)") ||
                    fail "$app: cannot recover the original signed package from the local source."
                mark "published/$app" "$version $image"
                continue
            fi
        fi
        if [[ -f "$state/published/$app" ]]; then
            read -r version image <"$state/published/$app"
            if [[ "$version" == "$(source_version "$app")" ]]; then
                jq -e --arg version "$version" --arg image "$image" '
                    .version.version == $version and
                    (.version.images[0] | (.repository + "@" + .index.digest) == $image)
                ' "$FP_SECRETS_DIR/operator/source-entries/$app.json" >/dev/null ||
                    fail "$app: missing or inconsistent signed source entry for $version."
                continue
            fi
        fi
        publish_app "$app"
    done
    local -a manifests=()
    for app in "${apps[@]}"; do manifests+=("$FP_SECRETS_DIR/operator/$app-manifest.json"); done
    check_suite_dependencies "fuzzypeanut-registry:$FP_SUITE_TAG" "${manifests[@]}"
    digest=$(cat "$FP_SECRETS_DIR"/operator/source-entries/*.json | sha256sum | cut -c1-64)
    key=$(cat "$state/index-fingerprint")
    [[ -f "$state/source-index" ]] && read -r serial recorded signer <"$state/source-index"
    # A new index key (R-11) re-signs the index even when no entry changed.
    [[ "$digest" == "$recorded" && "$key" == "$signer" && -f "$FP_SECRETS_DIR/sources/local/index.json" ]] && return
    serial=$((serial + 1))
    publisher index "$serial" "$(id -u)"
    docker run --rm --network none --user "$(id -u):999" -v "$FP_SECRETS_DIR/sources/.index-unsigned.json:/index.json:ro" \
        -v "$FP_SECRETS_DIR/ca/index.key:/index.key:ro" "fuzzypeanut-registry:$FP_SUITE_TAG" sign-index /index.json /index.key |
        publisher install-index "$(id -u)"
    mark source-index "$serial $digest $key"
}

# The local or official source, trusted by its index key's fingerprint; the platform fetches its index into the catalog.
# When this installer trusts another index key than the platform has configured for the source (an index key changed,
# R-11), the source is removed and added again with the new fingerprint: until then the platform refuses the index
# with INDEX_KEY_MISMATCH. Removing a source keeps every installed application; only its cached index and fetches go.
configure_source() {
    local fingerprint configured
    fingerprint=$(cat "$state/index-fingerprint")
    if done_stage source; then
        configured=$(sources source list | jq -r --arg name "$source_name" '.sources[] | select(.name == $name) | .fingerprint')
        if [[ -n "$configured" && "$configured" != "$fingerprint" ]]; then
            say "The $source_name source has a new index key: trusting $fingerprint instead of $configured"
            sources source remove "$source_name" >/dev/null
            rm -f "$state/source"
        fi
    fi
    if ! done_stage source; then
        sources source add "$source_name" "file:///sources/$source_name/" "$fingerprint" >/dev/null
        mark source
    fi
    sources source refresh "$source_name" >/dev/null || fail "The platform could not read the $source_name source. See suite.sh status."
}

# The operator's inputs of APP, before the controller provisions it: Files' object-storage credential, the one
# operator-supplied secret of the defaults, Contacts' import clients (none until contacts-migration; a release that does
# not declare them ignores them), and on Kubernetes each egress profile's destination document, which the
# Compose controller delivers itself.
operator_inputs() {
    [[ "$1" =~ ^(files|contacts)$ || ( "$fp_target" == kubernetes && "$1" =~ ^(mail|calendar)$ ) ]] || return 0
    configure inputs "$1" "$(controller application-scope "$FP_ORGANIZATION" "org.fuzzypeanut.$1" | tr -d '\r')" "$(id -u)"
    sync_inputs
}

# Installs APP from the local source the way an administrator confirms it in the Shell: the Registry fetches and
# verifies the package, records the confirmation, and the controller provisions its database and inputs, enrolls
# and starts the workload, which the activator activates once ready. The Registry can answer CATALOG_UNAVAILABLE (503)
# for a moment. Only this answer is tried again, under the same request, which the Registry records once.
source_install() {
    local app=$1 plugin="org.fuzzypeanut.$1" request status outcome fence attempt answer
    shift
    if ! done_stage "request/$app"; then mark "request/$app" "$(cat /proc/sys/kernel/random/uuid)"; fi
    request=$(cat "$state/request/$app")
    operator_inputs "$app"
    prepare_image "$app"
    for attempt in 1 2 3; do
        if answer=$(registry source-install "$FP_ORGANIZATION" "$(cat "$state/administrator")" owner-registry default "$request" \
            "$source_name" "$plugin" "$(source_version "$app")" "$(architecture)" "$@" 2>&1 >/dev/null); then break; fi
        printf '%s\n' "$answer" >&2
        grep -qx CATALOG_UNAVAILABLE <<<"$answer" && (( attempt < 3 )) || fail "The Registry refused to install $app."
        say "The Registry was not available to install $app (attempt $attempt of 3). Trying again in 5 seconds" >&2
        sleep 5
    done
    say "Submitted installation of $app to the Registry" >&2
    for attempt in $(seq 1 300); do
        status=$(registry source-install-status "$FP_ORGANIZATION" "$request")
        outcome=$(jq -r .state <<<"$status")
        case $outcome in
          active) break ;;
          refused|withdrawn) fail "$app was not installed ($outcome $(jq -r '.code // empty' <<<"$status")). See suite.sh status." ;;
        esac
        # Source installs provision asynchronously. Recheck once while waiting
        # in case the node collected the image before migration or rollout.
        if (( attempt == 5 )); then prepare_image "$app"; fi
        sleep 2
    done
    [[ "$outcome" == active ]] || {
        printf 'Last %s install status: %s\n' "$app" "$status" >&2
        platform_logs registry fetcher controller activator
        fail "$app did not become active ($outcome). Rerun install to retry; see suite.sh status."
    }
    fence=$(jq -er .fence <<<"$status")
    record_workload "$app" "$request" "$fence"
    mark "active/$app" "$(source_version "$app")"
}

# Records APP's workload, the one the controller runs for REQUEST and FENCE: its fence, host, request, workload
# identity and approved image. Each step returns on failure, also where a caller tolerates one.
record_workload() {
    local app=$1 request=$2 fence=$3 handoff principal approved host
    handoff=$(controller inspect-handoff "$fp_target" "$FP_ORGANIZATION" "$request" "$fence") || return
    principal=$(jq -er .workloadIdentities.api <<<"$handoff") || return
    approved=$(jq -er .workloads.api <<<"$handoff") || return
    host=$(workload_host "$FP_ORGANIZATION" "$request" "$fence")
    printf '%s\n%s\n%s\n%s\n%s\n' "$fence" "$host" "$request" "$principal" "$approved" >"$state/workload-$app.partial" || return
    mv "$state/workload-$app.partial" "$state/workload-$app" || return
    mark "request/$app" "$request"
}

# Follows each default application to the installation the platform runs now (issue #129). A re-enable, upgrade or
# rollback in the Administrative Shell gives it a new request and fence, and the controller a new workload, so the
# recorded one is replaced by the Registry's current native installation of its plugin. While the platform is
# stopped the Registry cannot answer, and the recorded workloads stay as they are.
follow_workloads() {
    local installs app request fence
    installs=$(registry native-installs "$FP_ORGANIZATION" "$fp_target" 2>/dev/null) || return 0
    # The AI plugin has a record once outside-access has restarted it.
    for app in "${apps[@]}" ai; do
        [[ -f "$state/workload-$app" ]] || continue
        # The Registry lists only installations whose fence may still run, oldest generation first.
        read -r request fence < <(jq -r --arg plugin "org.fuzzypeanut.$app" \
            '[.installations[] | select(.pluginId == $plugin)] | last // empty | "\(.requestId) \(.fence)"' <<<"$installs") ||
            continue
        [[ "$fence" != "$(sed -n 1p "$state/workload-$app")" || "$request" != "$(sed -n 3p "$state/workload-$app")" ]] ||
            continue
        record_workload "$app" "$request" "$fence" ||
            printf 'Warning: the current workload of %s could not be read. See suite.sh status.\n' "$app" >&2
    done
}

# The sharing directory admits each application's route. Authorization binds the workloads the controller enrolls to
# their plugin (issue #125), so the admission holds for every workload identity an activation gives the application,
# including a re-enable, upgrade or rollback in the Administrative Shell.
directory() {
    done_stage directory && return
    configure directory "$FP_ORGANIZATION" members "$source_name" contacts calendar mail files documents spreadsheets presentations
    platform_restart identity authorization
    platform_ready
    ensure_applications
    mark directory
}

# The policy of a new organization. The signed packages say which permissions are for the members and which only for the
# administrator, so it follows the source. The first restart of Authorization, in directory, loads the ceiling with them.
organization_policy() {
    done_stage policy && return
    configure policy "$FP_ORGANIZATION" "$(cat "$state/administrator")" members "$source_name"
    # An installation that stopped before mark, below, already has this policy.
    with_policy installed || operator authorization authorization install-policy installer "$FP_ORGANIZATION" 0 \
        /bootstrap/policy.json "${FP_ORGANIZATION_NAME:-Household}" >/dev/null ||
        fail "The organization's first policy could not be saved, for the reason above. After \"policy revision conflict\", an interrupted installation from another checkout already saved a different one: continue with install from that checkout."
    mark policy
}

# A configure.py command with the organization's current policy on its standard input: nothing, if it has none.
with_policy() {
    query_registry "SELECT jsonb_build_object('revision',revision,'policy',snapshot) FROM organization_policy
        WHERE organization_id='$FP_ORGANIZATION'" fp_authorization |
        docker run --rm -i --network none -v "$FP_SECRETS_DIR:/owner" \
            -v "$checkout/$installer/configure.py:/configure.py:ro" "$python_image" python -B /configure.py "$@"
}
administration() { with_policy administration "$FP_ORGANIZATION" "$(cat "$state/administrator")" "$source_name" "$@"; }
# After an update: names the permissions that this organization never admitted. Whether the operator left one out on
# purpose cannot be known, so the update gives them to nobody.
administration_notice() {
    local missing kind app permission route installs undecided=' '
    if [[ -f "$home/.undecided-access" ]]; then
        while read -r app; do
            undecided+="$app "
            printf '%s has a new permission in place of an earlier one, and the update gave it to nobody. Until an administrator decides, nobody can use the functions that need it. The question is in the Administrative Shell under Manage plugins.\n\n' "${app^}"
        done <"$home/.undecided-access"
        rm -f "$home/.undecided-access"
    fi
    missing=$(administration) && installs=$(installed_workloads) || return 0
    while read -r kind app permission route; do
        [[ "$kind" != required || "$undecided" != *" $app "* ]] || continue
        [[ -n "$kind" ]] && grep -q " org\.fuzzypeanut\.$app\$" <<<"$installs" || continue
        if [[ "$kind" == optional ]]; then
            printf '%s has administrative functions that nobody in this organization may use. The update changed no access. To give them to the first administrator, run:\n\n  bash %s/suite.sh grant-administration %s\n\n' \
                "${app^}" "$checkout/$installer" "$app"
        else
            printf '%s needs the permission %s for its route %s, which nobody in this organization has. The update changed no access, so members are refused there. INSTALL.md, section 7, says how to give it to them.\n\n' \
                "${app^}" "$permission" "$route"
        fi
    done <<<"$missing"
}
grant_administration() {
    local app=$1 revision
    revision=$(administration "$app") || exit 1
    operator authorization authorization install-policy installer "$FP_ORGANIZATION" "$revision" /bootstrap/policy.json >/dev/null ||
        fail 'The policy could not be saved, for the reason above. After "policy revision conflict", somebody else changed it at the same time: run the command again.'
    echo "The first administrator may now use the administrative functions of $app. Nobody else's access changed."
}

source_applications() {
    secure_packages
    if [[ "$fp_source" == release ]]; then release_py source "$(id -u)" "$(architecture)"; else publish; fi
    secure_sources
    organization_policy
    configure_source
    say "Installing applications from the $source_name source (providers first)"
    local app
    for app in "${apps[@]}"; do
        done_stage "active/$app" && continue
        printf '    %s\n' "$app"
        source_install "$app"
    done
    directory
}

# Reconciles one installed workload. Right after a start the Registry can refuse a connection or answer 503 for a
# moment, and a busy Docker Engine or Kubernetes API can take longer than the controller waits. Only these answers are
# tried again, so that start and restore do not leave an application stopped.
reconcile_connected() {
    # One attempt may take minutes with a slow engine, and the other applications wait for the last one.
    local request=$1 fence=$2 attempt answer limit=5 until=$((SECONDS + 120))
    for (( attempt = 1; ; attempt++ )); do
        if answer=$(controller reconcile-connected "$fp_target" "$FP_ORGANIZATION" "$request" "$fence" 2>&1 >/dev/null); then return 0; fi
        # Kubernetes gives the Pods of a removed workload 30 seconds to end.
        [[ "$answer" != *ADAPTER_WORKLOAD_DELETING* ]] || limit=15
        [[ "$answer" =~ HANDOFF_UNAVAILABLE|ADAPTER_(UNAVAILABLE|CREATE_FAILED|START_FAILED|CLEANUP_FAILED|WORKLOAD_DELETING) ]] &&
            (( attempt < limit && SECONDS < until )) || break
        sleep 3
    done
    printf '%s\n' "$answer" >&2
    return 1
}

# Lists "REQUEST FENCE PLUGIN" of every installation whose fence may still run, as the Registry records it.
installed_workloads() {
    local installs
    installs=$(registry native-installs "$FP_ORGANIZATION" "$fp_target") || return
    jq -er '.installations | map("\(.requestId) \(.fence) \(.pluginId)") | join("\n")' <<<"$installs"
}

# Lists, in the same form, the installed applications that do not run. All of them get the same two minutes to become
# ready. When in doubt an application counts as missing. The controller must not read the list from standard input.
missing_applications() {
    local installs request fence plugin handoff errors index=0
    local -a ready=()
    installs=$(installed_workloads) || return
    errors=$(mktemp) || return
    while read -r request fence plugin <&3; do
        [[ -n "$request" ]] || continue
        workload_ready "$(workload_host "$FP_ORGANIZATION" "$request" "$fence")" </dev/null >/dev/null 2>&1 &
        ready+=("$!")
    done 3<<<"$installs"
    while read -r request fence plugin <&3; do
        [[ -n "$request" ]] || continue
        wait "${ready[index++]}" && continue
        if handoff=$(controller inspect-handoff "$fp_target" "$FP_ORGANIZATION" "$request" "$fence" 2>"$errors" </dev/null); then
            # A plugin without a service has no workload.
            jq -e '.workloads | type == "object" and (has("api") | not)' <<<"$handoff" >/dev/null 2>&1 && continue
        elif grep -q HANDOFF_DENIED "$errors" && installs=$(installed_workloads) &&
            ! grep -qxF "$request $fence $plugin" <<<"$installs"; then
            # Disabled or uninstalled since. A denial alone can also mean that the controller itself is refused.
            continue
        fi
        printf '%s %s %s\n' "$request" "$fence" "$plugin"
    done 3<<<"$installs"
    rm -f "$errors"
}
application_names() { awk '!seen[$3]++ {print $3}' | sed 's/^org\.fuzzypeanut\.//' | paste -sd, - | sed 's/,/, /g'; }

# A workload can be missing after a start that failed or after the controller removed it. Before install or update reports
# success, start again what is missing. No new attempt starts after ten minutes.
ensure_applications() {
    local missing again='' list request fence plugin until=$((SECONDS + 600))
    while true; do
        missing=$(missing_applications) || fail 'The installed applications could not be listed. Run the same command again.'
        if [[ -n "$missing" ]]; then
            (( SECONDS < until )) || break
            say "Starting again: $(application_names <<<"$missing")"
            list=$missing again+=$missing$'\n'
        elif [[ -n "$again" ]]; then
            # On Kubernetes the controller records a workload as running only once its Pod is ready.
            list=$again again=''
        else
            return 0
        fi
        while read -r request fence plugin <&3; do
            [[ -z "$request" ]] || reconcile_connected "$request" "$fence" || true
        done 3< <(sort -u <<<"$list")
    done
    platform_logs registry controller
    fail "Installed but not running: $(application_names <<<"$missing"). See suite.sh status, then run the same command again."
}

# Sorts missing applications, as missing_applications lists them, into the names in stopped, waiting (for a secret or a
# network profile), broken (their database could not be set up) and unfinished (their set-up goes on). waiting and
# broken carry the Registry's code. start changes nothing for the last three; the controller works on their set-up by
# itself. A revision without that record has none.
sort_missing() {
    local request fence plugin code codes
    stopped='' waiting='' broken='' unfinished=''
    [[ -n "$1" ]] || return 0
    codes=$(query_registry "SELECT i.request_id||' '||coalesce(string_agg(DISTINCT p.code,'/'),'RUNNING') FROM registry_intent i
        LEFT JOIN registry_provisioning p ON p.organization=i.organization AND p.request_id=i.request_id AND p.state='failed'
        WHERE NOT registry_provisioning_complete(i.organization,i.request_id,i.snapshot) GROUP BY i.request_id" 2>/dev/null) || codes=''
    while read -r request fence plugin; do
        code=$(awk -v request="$request" '$1 == request {print $2}' <<<"$codes")
        plugin=${plugin#org.fuzzypeanut.}
        case $code in
          '') stopped+=${stopped:+, }$plugin ;;
          RUNNING) unfinished+=${unfinished:+, }$plugin ;;
          *FAILED*) broken+="${broken:+, }$plugin ($code)" ;;
          *) waiting+="${waiting:+, }$plugin ($code)" ;;
        esac
    done <<<"$1"
}

# Ends start, restore and rollback, whose own work is done by now: prints DONE and REST if every installed application
# runs, is still being set up or waits for input. Otherwise the line names those that do not run, with the command
# START, and the status is 75, which no failed step of a restore uses. A rollback that ran an earlier revision's start
# thereby knows that it is back.
finish() {
    local missing errors reason='' start=${3:-bash tools/installer/suite.sh start} stopped waiting broken unfinished
    errors=$(mktemp)
    if ! missing=$(missing_applications 2>"$errors"); then
        if grep -q USAGE "$errors"; then
            # The Registry of an earlier revision has no such list.
            rm -f "$errors"
            printf '%s%s\n' "$1" "$2"
            echo 'This revision cannot list its applications, so it is unknown whether all of them run. suite.sh status shows them.'
            return 0
        fi
        cat "$errors" >&2
        rm -f "$errors"
        printf 'Error: %s, but the installed applications could not be listed. To check them: bash tools/installer/suite.sh health\n' "$1" >&2
        return 75
    fi
    rm -f "$errors"
    sort_missing "$missing"
    [[ -z "$unfinished" ]] || echo "Still being set up, so not running yet: $unfinished." >&2
    [[ -z "$waiting" ]] || echo "Waiting for input, so not running: $waiting. start does not change that; see INSTALL.md, Troubleshooting." >&2
    [[ -z "$stopped" ]] || reason=" these applications are not running: $stopped. To start them: $start"
    if [[ -n "$broken" ]]; then
        [[ -z "$reason" ]] || reason+='. Also,'
        reason+=" these applications could not be set up: $broken. start does not change that; see INSTALL.md, Troubleshooting"
    fi
    if [[ -z "$reason" ]]; then
        printf '%s%s\n' "$1" "$2"
        return 0
    fi
    printf 'Error: %s, but%s\n' "$1" "$reason" >&2
    return 75
}

# Starts the default applications, then every other plugin installed from a source (in the Administrative Shell)
# whose fence may still run, so that start and restore bring back the whole installation. On Kubernetes the
# controller records a workload running only once its Pod is ready, and a recreated workload has new keys, which the
# controller admits for its plugin, so the sharing directory admits them too.
reconcile_applications() {
    local app fence request approved plugin entry
    local -A seen=()
    local -a started=() image=()
    follow_workloads
    for app in "${apps[@]}"; do
        [[ -f "$state/workload-$app" ]] || continue
        { read -r fence; read -r _; read -r request; read -r _; read -r approved; } <"$state/workload-$app"
        seen[$request]=1
        prepare_image "$app" "$approved" "${1:-$FP_SUITE_TAG}"
        if reconcile_connected "$request" "$fence"; then
            started+=("$request $fence $app $approved")
        else
            printf 'Warning: %s did not start. To start it: bash tools/installer/suite.sh start\n' "$app" >&2
        fi
    done
    while read -r request fence plugin <&3; do
        [[ -n "$request" && -z "${seen[$request]:-}" ]] || continue
        if reconcile_connected "$request" "$fence"; then
            started+=("$request $fence $plugin")
        else
            printf 'Warning: %s did not start. To start it: bash tools/installer/suite.sh start\n' "$plugin" >&2
        fi
    done 3< <(registry native-installs "$FP_ORGANIZATION" "$fp_target" |
        jq -r '.installations[] | "\(.requestId) \(.fence) \(.pluginId)"')
    for entry in "${started[@]}"; do
        read -r request fence plugin approved <<<"$entry"
        image=()
        if [[ -n "$approved" ]]; then image=("$plugin" "$approved" "${1:-$FP_SUITE_TAG}"); fi
        if ! observe_running "$(workload_host "$FP_ORGANIZATION" "$request" "$fence")" "$request" "$fence" "${image[@]}"; then
            # During an update return to the backup instead of reporting success with an unavailable workload.
            (( $# == 0 )) || fail "$plugin did not become ready during update."
            printf 'Warning: %s did not become ready. To start it: bash tools/installer/suite.sh start\n' "$plugin" >&2
        fi
    done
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
    local app container controllers
    # The controllers first: an attempt that is under way would start an application again behind this command.
    controllers=$(running_controllers)
    # shellcheck disable=SC2086
    [[ -z "$controllers" ]] || docker stop $controllers >/dev/null
    for app in "${apps[@]}"; do stop_workload "$app"; done
    for container in $(docker ps -q --filter label=fuzzypeanut.io/execution --filter "network=${project}_connected"); do
        docker stop "$container" >/dev/null
    done
}

enrollment_notice() {
    if [[ "$FP_IDENTITY" == oidc ]]; then
        cat <<EOF

FuzzyPeanut is installed with all seven applications, signing in through $FP_OIDC_ISSUER.

  Administrative Shell  https://$FP_ADMIN_HOST:$FP_ADMIN_PORT
  Workspace             https://$FP_APP_HOST:$FP_APP_PORT
  Certificate authority $FP_SECRETS_DIR/development-ca.crt

Register exactly these two redirect URIs for client $FP_OIDC_CLIENT_ID at the identity provider:

  https://$FP_APP_HOST:$FP_APP_PORT/api/v1/auth/oidc/callback
  https://$FP_ADMIN_HOST:$FP_ADMIN_PORT/api/v1/auth/oidc/callback

Trust the certificate authority in your browser. Within one hour, the first administrator opens this one-time link
and signs in at the identity provider; the identity that signs in becomes the administrator's:

  https://$FP_ADMIN_HOST:$FP_ADMIN_PORT/#invitation=$(cat "$FP_SECRETS_DIR/credentials/enrollment-invitation")

If the invitation expires before anyone accepts it, run: bash tools/installer/suite.sh renew-enrollment
EOF
        return
    fi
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

# Data primitives of backup and restore: the PostgreSQL cluster as SQL and the object store as tar.gz streams.
# dump_database writes every database as they all are at one moment, however long the writing takes. A session for each
# database keeps its state (an exported snapshot), and a lock on its tables, so that nothing alters or empties one
# before it is written. The holder of another lock may be paused, so one that is not free within 10 seconds ends the
# backup. Then the roles are written and the line below, and the databases follow once a line arrives on the standard
# input. The end of the standard input ends everything.
#
# PostgreSQL is process 1 of its container and inherits every process whose parent has ended. It takes one that ends by
# a signal, or with a status above 1, for a crash of its own and restarts. So this script waits for what it stops, what
# can outlive it ends with 0 or 1, and SIGPIPE is ignored.
dump_kept='-- Every database is kept as it is now.'
dump_script=$(cat <<'SCRIPT'
set -euo pipefail
trap '' PIPE
export PGPASSWORD="$(cat /run/fp/admin-password)" PGUSER=postgres
export PGOPTIONS='-c idle_in_transaction_session_timeout=0 -c transaction_timeout=0 -c statement_timeout=0 -c lock_timeout=10000'
query=(psql -X -q -At -v ON_ERROR_STOP=1)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
"${query[@]}" -d postgres >"$work/databases" <<'SQL'
SELECT datname FROM pg_database WHERE datallowconn AND datconnlimit <> -2 ORDER BY datname <> 'template1', datname
SQL
mapfile -t databases <"$work/databases"
sessions=()
for number in "${!databases[@]}"; do
    exec {session}> >("${query[@]}" -d "${databases[number]}" >/dev/null || touch "$work/failed")
    sessions[number]=$session
    cat >&"$session" <<SQL
SELECT coalesce('LOCK TABLE ' || string_agg(oid::regclass::text, ', ') || ' IN ACCESS SHARE MODE;', '') AS locks
    FROM pg_class WHERE relkind IN ('r', 'p') AND relpersistence <> 't' AND oid >= 16384 \gset
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
:locks
SELECT pg_export_snapshot() \g '$work/$number'
SQL
done
for number in "${!databases[@]}"; do
    until [[ -s "$work/$number" ]]; do
        [[ ! -e "$work/failed" ]] || { echo 'The state of a database could not be kept.' >&2; exit 1; }
        sleep 0.1
    done
done
"${query[@]}" -d postgres <<'SQL'
SELECT format('DROP DATABASE IF EXISTS %I;', datname) FROM pg_database
    WHERE datallowconn AND datconnlimit <> -2 AND datname NOT IN ('template1', 'postgres') ORDER BY datname
SQL
pg_dumpall --globals-only --clean --if-exists
printf '%s\n' "$1"
read -r _
for number in "${!databases[@]}"; do
    options=(--create)
    case "${databases[number]}" in template1 | postgres) options=(--clean --if-exists --create) ;; esac
    # A session that has ended took its snapshot with it, and pg_dump refuses.
    pg_dump "${options[@]}" --snapshot="$(cat "$work/$number")" --lock-wait-timeout=30000 -d "${databases[number]}" &
    writer=$!
    while kill -0 "$writer" 2>/dev/null; do
        status=0
        read -r -t 0.2 _ || status=$?
        # Above 128: nothing arrived in time.
        ((status == 0 || status > 128)) || { kill "$writer"; wait "$writer" || true; exit 1; }
    done
    wait "$writer"
    session=${sessions[number]}
    exec {session}>&-
done
SCRIPT
)
dump_database() { dc exec -T postgres bash -c "$dump_script" bash "$dump_kept"; }
# start_dump FILE LIMIT returns when every database is kept as it is, or fails after LIMIT seconds (0: none).
# finish_dump lets the databases be written and waits for them; stop_dump gives up. The dump also ends with this process.
dump_pid=
dump_input=
start_dump() {
    local began=$SECONDS
    # The process that writes has only this script's end of the pipe as its standard input.
    coproc DUMP { dump_database >"$1"; }
    dump_pid=$DUMP_PID dump_input=${DUMP[1]}
    until grep -Fqx -e "$dump_kept" "$1" 2>/dev/null; do
        kill -0 "$dump_pid" 2>/dev/null || fail 'The state of the databases could not be kept: PostgreSQL did not answer, or a long transaction locks a table (lock timeout). Run backup again when that has ended.'
        (($2 == 0 || SECONDS - began < $2)) || return 1
        sleep 0.2
    done
}
finish_dump() {
    echo >&"$dump_input" || true
    wait "$dump_pid" || fail 'The databases could not be copied: the connection to PostgreSQL broke off, or it refused.'
    dump_pid=
    exec {dump_input}>&-
    dump_input=
}
stop_dump() {
    [[ -z "$dump_input" ]] || exec {dump_input}>&-
    dump_input=
    [[ -n "$dump_pid" ]] || return 0
    for _ in $(seq 1 50); do kill -0 "$dump_pid" 2>/dev/null || break; sleep 0.2; done
    kill "$dump_pid" 2>/dev/null
    dump_pid=
}
load_database() {
    dc exec -T postgres sh -ec 'export PGPASSWORD="$(cat /run/fp/admin-password)"; exec psql -X -q -v ON_ERROR_STOP=0 -U postgres -d postgres'
}
# query_registry SQL [DATABASE]: the answer of the Registry's database, or of another service's, to the query SQL.
query_registry() {
    dc exec -T postgres sh -ec 'export PGPASSWORD="$(cat /run/fp/admin-password)"
        exec psql -X -v ON_ERROR_STOP=1 -U postgres -d "$2" -Atc "$1"' sh "$1" "${2:-fp_registry}" </dev/null
}
# The object store is copied twice: completely while the services write, then, during the pause, what is new or changed.
# Nothing here trusts that the first copy is complete, because content is written, deleted and renamed meanwhile. A list
# of all files is made before it, and what it really holds is read back. A file counts as copied only if it is in the
# archive and its size, times and inode are the same in the first list and in the list made during the pause. Everything
# else goes into the second archive. The second list, storage-files.gz, says what the two together must give back.
#
# in_objects SCRIPT ARGUMENTS... runs a bash script where the object store is at /data. objects_access is ro or rw.
objects_access=ro
in_objects() {
    local script=$1
    shift
    docker run --rm -i --network none -v "$project"_storage-data:/data:"$objects_access" --entrypoint bash "$postgres_image" \
        -euo pipefail -c "$script" bash "$@"
}
# For copies: makes the object store reachable for in_objects.
prepare_objects() { :; }
# in_backup DIRECTORY SCRIPT: the same for the files of a backup, at /backup.
in_backup() {
    docker run --rm --network none -v "$1:/backup:ro" --entrypoint bash "$postgres_image" -euo pipefail -c "$backup_tools$2" </dev/null
}
# TYPE SIZE CHANGED CHANGED INODE PATH, each ended by a zero byte. With "settled" only files that were last changed more
# than two seconds ago, since a second change within one tick of the clock would not show; what vanishes meanwhile is
# left out.
list_objects='cd /data
if [[ "$1" == settled ]]; then
    find . -mindepth 1 -type f ! -newerct "@$(($(date +%s) - 2))" -printf "%y %s %T@ %C@ %i %p\0" 2>/dev/null || [[ $? == 1 ]]
else
    # The last entry shows that nothing of the list was lost on its way.
    find . -mindepth 1 -printf "%y %s %T@ %C@ %i %p\0"
    printf "end\0"
fi'
# files_in prints "SIZE PATH" of the files in an archive, and "d PATH" of its directories. tar writes a name with other
# characters than printable ASCII, or with a backslash, in its own way. Such an unusual name never counts as copied by
# the first archive. plain gives the entries of a list without them, one in each line, and unusual those, as they are.
# Sorted files on the disk, not tables in memory, so that millions of objects need no more memory.
backup_tools='export LC_ALL=C
cd /tmp
sorted() { sort -S 64M "$@"; }
files_in() {
    tar tvzf "$1" --numeric-owner --quoting-style=escape | awk '"'"'
        /^[-d]/ { type = substr($0, 1, 1); size = $3; sub(/^[^ ]+ +[^ ]+ +[^ ]+ +[^ ]+ +[^ ]+ /, "")
                  if (type == "d") { sub(/\/$/, ""); print "d " $0 } else print size " " $0 }'"'"'
}
plain() { sed -z "/[^ -~]/d; /\\\\/d" | tr "\0" "\n"; }
unusual() { sed -zn "/[^ -~]/{p;d}; /\\\\/p"; }
unusual_files() { unusual | { grep -zc "^f " || [[ $? == 1 ]]; }; }
# "SIZE PATH", a tab, and the times and inode of a file; "TYPE PATH" of anything else.
keys() {
    awk '"'"'{ type = $1; size = $2; rest = $3 " " $4 " " $5; sub(/^[^ ]+ [^ ]+ [^ ]+ [^ ]+ [^ ]+ /, "")
        if (type == "f") print size " " $0 "\t" rest; else print type " " $0 }'"'"' | sorted
}
# The entries of the second list.
now() {
    [[ "$(tail -zn 1 /backup/.now | tr -d "\0")" == end ]] || { echo "The list of the object storage is not complete." >&2; exit 1; }
    sed -z "\$d" /backup/.now
}
none() { if [[ -s "$2" ]]; then echo "$1:" >&2; head -5 "$2" >&2; exit 1; fi; }
'
# The first copy, into DIRECTORY, and the keys of what is proved to be in it (.copied).
copy_objects() {
    prepare_objects
    in_objects "$list_objects" settled </dev/null >"$1/.before"
    # 1: a file changed or vanished while tar read it.
    in_objects 'tar czf - --hard-dereference -C /data . || [[ $? == 1 ]]' </dev/null >"$1/storage.tar.gz"
    in_backup "$1" 'files_in /backup/storage.tar.gz | sorted >archived
        plain </backup/.before | keys | join -t "$(printf "\t")" - archived >files
        { grep "^d " archived || [[ $? == 1 ]]; } | sorted - files' >"$1/.copied"
}
# The second copy, while nothing writes.
# Its commands return their failure themselves, because the caller tells the reason.
copy_changes() {
    in_objects "$list_objects" all </dev/null >"$1/.now" || return
    in_backup "$1" 'now | plain | keys | comm -23 - /backup/.copied | cut -f 1 | cut -d " " -f 2- | tr "\n" "\0"
        now | unusual | sed -zE "s/^([^ ]+ ){5}//"' >"$1/.needed" || return
    in_objects 'cd /data; tar czf - --hard-dereference --no-recursion --null -T - || exit 1' <"$1/.needed" >"$1/storage-changes.tar.gz"
}
# Proves that the second archive holds every file that the first one was not proved to hold, and writes storage-files.gz:
# TYPE SIZE PATH (the size of a file, otherwise 0).
check_copies() {
    in_backup "$1" 'files_in /backup/storage-changes.tar.gz | { grep -v "^d " || [[ $? == 1 ]]; } | sorted >changes
        now | plain | keys | comm -23 - /backup/.copied | { grep "^[0-9]" || [[ $? == 1 ]]; } | cut -f 1 | sorted | comm -23 - changes >missing
        none "Not copied" missing
        [[ "$({ grep -cF "\\" changes || [[ $? == 1 ]]; })" == "$(now | unusual_files)" ]]' ||
        fail 'The copies of the object storage are not complete, so this backup could not be restored. Run backup again.'
    in_backup "$1" 'now | sed -zE "s/^([^f]) [0-9]+/\1 0/; s/^(. [0-9]+) [^ ]+ [^ ]+ [^ ]+ /\1 /" | sorted -z | gzip' >"$1/storage-files.gz"
    # As restore will check it, now that everything is written.
    check_objects "$1" || fail 'The copies of the object storage are not complete, so this backup could not be restored. Run backup again.'
    rm -f "$1/.before" "$1/.now" "$1/.copied" "$1/.needed"
}
# Whether the archives of BACKUP give back what its list names. A backup of an earlier installer has no list.
check_objects() {
    [[ -f "$1/storage-files.gz" ]] || return 0
    in_backup "$1" 'gunzip -c /backup/storage-files.gz >list
        { grep -zEv "^[a-z] [0-9]+ \./." list || [[ $? == 1 ]]; } >wrong
        { grep -zE "/\.\.(/|$)" list || [[ $? == 1 ]]; } >>wrong
        none "Not a list of the object storage" wrong
        plain <list | { grep "^f " || [[ $? == 1 ]]; } | cut -d " " -f 2- | sorted >listed
        for archive in storage storage-changes; do files_in "/backup/$archive.tar.gz" | { grep -v "^d " || [[ $? == 1 ]]; } | sorted >"$archive"; done
        sorted -mu storage storage-changes | comm -23 listed - >missing
        none "In neither archive" missing
        # The second archive replaces what the first one holds.
        { grep -vF "\\" storage-changes || [[ $? == 1 ]]; } | comm -13 listed - >other
        none "Not in the list" other
        [[ "$({ grep -cF "\\" storage-changes || [[ $? == 1 ]]; })" == "$(unusual_files <list)" ]]'
}
# Reads what the second list reads, the names and times of all objects, so that the system has them in memory during
# the pause. From a disk under load this took minutes for 300,000 objects, and about 15 seconds from memory.
warm_objects='find /data -size +0 >/dev/null 2>&1 || true'
read_objects() { in_objects "$warm_objects" </dev/null; }
# unpack_objects BACKUP DIRECTORY [TAR OPTIONS...] restores the object store into DIRECTORY and proves it against the list:
# the first archive, without what is not in the list, then the second.
unpack_objects() {
    local source=$1 archive
    shift
    if [[ ! -f "$source/storage-files.gz" ]]; then
        # A backup of an earlier installer: tar's incremental archives. This can fail with "Cannot rename" (INSTALL.md).
        for archive in "$source/storage.tar.gz" "$source/storage-changes.tar.gz"; do
            [[ -f "$archive" ]] || continue
            in_objects 'cd "$1"; shift; tar xzf - --listed-incremental=/dev/null "$@"' "$@" <"$archive"
        done
        return
    fi
    in_objects 'cd "$1"; shift; tar xzf - "$@"' "$@" <"$source/storage.tar.gz"
    in_objects 'export LC_ALL=C; cd "$1"; gunzip | sed -zE "s/^(.) [0-9]+ /\1 /" | sort -z -S 64M >/tmp/listed
        find . -mindepth 1 -printf "%y %p\0" | sort -z -S 64M | comm -z23 - /tmp/listed | sed -z "s/^. //" | xargs -0r rm -rf --' "$1" <"$source/storage-files.gz"
    in_objects 'cd "$1"; shift; tar xzf - "$@"' "$@" <"$source/storage-changes.tar.gz"
    in_objects 'export LC_ALL=C; cd "$1"; gunzip >/tmp/listed
        find . -mindepth 1 \( -type f -printf "%y %s %p\0" -o -printf "%y 0 %p\0" \) | sort -z -S 64M | cmp - /tmp/listed' "$1" <"$source/storage-files.gz" ||
        fail 'The restored object storage is not what the backup lists.'
}
restore_objects() {
    local objects_access=rw
    dc create storage >/dev/null 2>&1
    unpack_objects "$1" /data
}
# Removes the PostgreSQL and object-storage volumes before a restore, once teardown has stopped everything using them.
reset_data() { docker volume rm "${project}_postgres-data" "${project}_storage-data" >/dev/null 2>&1 || true; }
# Whether PostgreSQL's data exists. If that cannot be told, it counts as existing.
database_exists() {
    local volumes
    volumes=$(docker volume ls -q) || return 0
    grep -qxF "${project}_postgres-data" <<<"$volumes"
}
# Whether PostgreSQL runs. If that cannot be told, it counts as running, so that nobody stops it.
database_running() {
    local running
    running=$(dc ps -q --status running postgres 2>/dev/null) || return 0
    [[ -n "$running" ]]
}
database_stop() { dc stop postgres >/dev/null; }

# The publisher keys that the Registry holds as revoked, as {KEY_ID: entry}, read from its database, so that the
# installer of one release can ask the Registry of another. PostgreSQL is started only if it does not answer.
# With `compromised VERSION`, only those revoked for good: by an administrator in the Administrative Shell, or because
# release VERSION names them (named_publishers). The others were only dropped in a rotation.
revoked_publishers() {
    local only='' named
    if [[ "${1:-}" == compromised ]]; then
        named=$(named_publishers "$2") || return
        only=" AND ('$named'::jsonb ? key OR EXISTS (SELECT FROM registry_journal
            WHERE action='publisher-revoke' AND split_part(subject,' ',2)=key))"
    fi
    local query="SELECT coalesce(jsonb_object_agg(key,value),'{}') FROM registry_authority
        CROSS JOIN LATERAL jsonb_each(trust) WHERE value->>'status'='revoked'$only"
    # Without data, starting PostgreSQL would only make an empty database.
    query_registry "$query" 2>/dev/null || { database_exists && database_up && query_registry "$query"; }
}
# Prints t if the Registry trusts the publisher key KEY_ID with PUBLIC_KEY, otherwise f. Both come from the installer's
# checked release description.
trusts_publisher() {
    [[ "$1" =~ ^[A-Za-z0-9._:-]{1,128}$ && "$2" =~ ^[A-Za-z0-9_-]{43}$ ]] || return
    query_registry "SELECT coalesce(bool_or(value->>'status'='active' AND value->>'public_key'='$2'),false)
        FROM registry_authority CROSS JOIN LATERAL jsonb_each(trust) WHERE key='$1'"
}
# The publisher keys that the signed installer of release VERSION names as compromised (revokedPublishers), a JSON list.
named_publishers() {
    local named='[]' bundle="$home/installers/$1/fuzzypeanut-installer.tar.gz"
    if [[ "$fp_source" == release ]]; then
        if [[ ! -f "$bundle" || "$(installer_revision)" == "$1" ]]; then
            named=$(jq -ce '.revokedPublishers // []' "$checkout/$official") || return
        else
            named=$(tar -xzOf "$bundle" "$official" | jq -ce '.revokedPublishers // []') || return
        fi
        # The IDs go into a query.
        jq -e 'all(.[]; test("^[A-Za-z0-9._:-]{1,128}$"))' <<<"$named" >/dev/null || return
    fi
    printf '%s\n' "$named"
}
# Revokes again, in a database just restored from a backup, the publisher keys recorded in
# FP_HOME/revoked-publishers.json, which rollback writes: a backup from before a revocation still trusts the key. The
# journal gets the entry of a revocation in the Shell where the backup has none, so that the key counts as revoked for
# good in later rollbacks too.
carry_revocations() {
    local current next entries
    [[ -f "$home/revoked-publishers.json" ]] || return 0
    entries=$(jq -r --arg quote "'" '[to_entries[] | [.key, .value.publisher, .value.namespace, .value.public_key]] |
        tojson | gsub($quote; $quote + $quote)' "$home/revoked-publishers.json")
    query_registry "INSERT INTO registry_journal(operator,action,subject)
        SELECT 'suite.sh rollback','publisher-revoke',concat_ws(' ',a.generation+1,e->>0,e->>1,e->>2,
            encode(sha256(decode(translate(e->>3,'-_','+/')||'=','base64')),'hex'))
        FROM registry_authority a, jsonb_array_elements('$entries') e WHERE NOT EXISTS (SELECT FROM registry_journal
            WHERE action='publisher-revoke' AND split_part(subject,' ',2)=e->>0)" >/dev/null
    current=$(query_registry "SELECT jsonb_build_object('generation',generation,'trust',trust) FROM registry_authority")
    next=$(jq -cS --slurpfile revoked "$home/revoked-publishers.json" '.trust + $revoked[0]' <<<"$current")
    [[ "$next" != "$(jq -cS .trust <<<"$current")" ]] || return 0
    # Written in place, which keeps the file's owner and mode.
    docker run --rm -i --network none -v "$FP_SECRETS_DIR/operator:/operator" "$python_image" \
        sh -c 'cat >/operator/publisher-trust.json' <<<"$next"
    registry trust "$(jq -er .generation <<<"$current")" /bootstrap/publisher-trust.json >/dev/null
    say "Kept these publisher keys revoked: $(jq -r 'keys | join(", ")' "$home/revoked-publishers.json")"
}

# A restore that did not finish left incomplete data, which may lack publisher keys that were revoked. Nothing starts on it.
refuse_unfinished_restore() {
    [[ -f "$home/.restoring" ]] || return 0
    if [[ "$(cat "$home/.restoring")" == rollback ]]; then
        fail 'A rollback did not finish, so the data is incomplete. Run rollback again.'
    fi
    fail 'A restore did not finish, so the data is incomplete. Run restore again, with the same or another backup.'
}

# Before restore stops anything: refuses if a publisher key that was revoked for good would be trusted again with the
# database of backup SOURCE (PRD 0095 R-19).
check_restored_trust() {
    local source=$1 option=$2 tag revoked returning started='' refusal='' only=compromised
    [[ "$option" != --rolling-back ]] || return 0  # rollback_update decided
    if [[ "$option" == --ignore-revocations ]]; then
        rm -f "$home/revoked-publishers.json"
        echo 'Warning: a publisher key that was revoked after this backup is trusted again. Revoke it again in the Administrative Shell, under Publishers.' >&2
        return
    fi
    if [[ ! -f "$home/tag" ]] || ! database_exists; then
        echo 'Warning: there is no current database to compare the backup with. If a publisher key was revoked after this backup, revoke it again in the Administrative Shell, under Publishers.' >&2
        return
    fi
    tag=$(cat "$home/tag")
    # If the installed release's list of compromised keys is damaged, every revoked key counts.
    named_publishers "$tag" >/dev/null 2>&1 || only=''
    # An earlier restore was compared, then deleted the data, and did not finish loading the backup. PostgreSQL can answer
    # with the keys but without the journal that says which were revoked for good, so every revoked key counts.
    if [[ -f "$home/.restoring" ]]; then
        only=''
        echo 'Warning: an earlier restore did not finish, so the current database may be incomplete, and this backup cannot be fully compared with it. If a publisher key was revoked after this backup, revoke it again in the Administrative Shell, under Publishers.' >&2
    fi
    database_running || started=1
    if ! revoked=$(revoked_publishers $only "$tag" 2>/dev/null); then
        [[ ! -f "$home/.restoring" ]] || return 0
        [[ -z "$started" ]] || database_stop || true
        fail 'The current database does not answer, so this restore could trust a revoked publisher key again. Nothing was changed. To restore anyway, add --ignore-revocations, then revoke the key again in the Administrative Shell, under Publishers.'
    fi
    # Those that an interrupted rollback recorded are revoked again in any case.
    [[ ! -f "$home/revoked-publishers.json" ]] ||
        revoked=$(jq -c --slurpfile kept "$home/revoked-publishers.json" 'with_entries(select(.key as $key | $kept[0] | has($key) | not))' <<<"$revoked")
    returning=
    if [[ "$revoked" != '{}' ]]; then
        # The one row of registry_authority in the dump. COPY doubles each backslash.
        returning=$(gunzip -c "$source/postgres.sql.gz" | awk -F '\t' '
            take { print $column; take = 0 }
            /^COPY public\.registry_authority \(/ {
                split($0, part, /[()]/); count = split(part[2], names, ", ")
                for (i = 1; i <= count; i++) if (names[i] == "trust") { column = i; take = 1 }
            }' | sed 's/\\\\/\\/g' | jq -er --argjson revoked "$revoked" \
            '[to_entries[] | select(.value.status == "active" and (.key as $key | $revoked | has($key))) | .key] | join(", ")') ||
            refusal='The publisher keys in the backup cannot be read. Nothing was changed.'
    fi
    [[ -n "$refusal$returning" ]] || return 0
    [[ -z "$started" ]] || database_stop || true
    [[ -z "$refusal" ]] || fail "$refusal"
    fail "Refused: this backup trusts a publisher key that was revoked since: $returning. Applications signed with it would run again. To restore it anyway, add --ignore-revocations, then revoke the key again in the Administrative Shell, under Publishers. Nothing was changed."
}

# Records where a new installation runs. Compose has nothing to record.
record_cluster() { :; }

# Pausing for a backup. Files keeps its records in PostgreSQL and its content outside, and every service and application
# has a database of its own, so the copies belong together only if nothing writes from the moment the databases are kept
# until the storage is copied. Paused processes keep their connections and continue where they were.
#
# The containers that can change the installation's data, listed with the OPTIONS of docker ps: all of the Compose project and
# all on its data networks (applications, plugins and their migrations), but not PostgreSQL itself.
writers() {
    docker ps --no-trunc "$@" --format '{{.ID}}|{{.Label "com.docker.compose.project"}}|{{.Label "com.docker.compose.service"}}|{{.Networks}}' |
        awk -F '|' -v project="$project" '
            $2 == project { if ($3 != "postgres") print $1; next }
            "," $4 "," ~ "," project "_(postgres|connected|storage)," { print $1 }' | sort
}
running_writers() { writers --filter status=running "$@"; }
# What must not change during the pause.
writer_states() { writers -a | xargs -r docker inspect --format '{{.Id}} {{.State.Paused}} {{.State.StartedAt}}'; }
# The controllers are stopped, not paused: the deployment controller removes a workload when an answer of the Registry
# is late, which it would be for a request open during the pause.
# They stay stopped until the databases are written, because only they change a database's structure while the
# installation runs.
stopped_controllers=
running_controllers() {
    local service
    for service in controller activator; do
        docker ps -q --no-trunc --filter "label=com.docker.compose.project=$project" --filter "label=com.docker.compose.service=$service"
    done
}
stop_controllers() {
    # shellcheck disable=SC2086
    [[ -z "$stopped_controllers" ]] || docker stop $stopped_controllers >/dev/null
}
# Without dc, which needs disk space.
start_controllers() {
    # shellcheck disable=SC2086
    [[ -z "$stopped_controllers" ]] || docker start $stopped_controllers >/dev/null
}
# Whether the migration of an application runs, which the controller started.
migrating() { [[ -n "$(running_writers --filter label=fuzzypeanut.io/migration)" ]]; }
pause_writers() {
    local running
    for _ in $(seq 1 10); do
        running=$(running_writers)
        [[ -n "$running" ]] || return 0
        # A container that ends meanwhile makes this fail; the next round tells.
        # shellcheck disable=SC2086
        docker pause $running >/dev/null 2>&1 || true
    done
    fail 'Not every service could be paused, so no consistent backup is possible now. Run backup again.'
}
unpause_writers() {
    local paused attempt
    for attempt in $(seq 1 30); do
        if paused=$(writers --filter status=paused); then
            [[ -n "$paused" ]] || return 0
            # shellcheck disable=SC2086
            docker unpause $paused >/dev/null 2>&1 || true
        fi
        ((attempt < 3)) || sleep 1
    done
    return 1
}

# One command at a time changes what runs here. The number of its process is in FP_HOME/.lock; a process that is gone
# holds nothing. A command that this one starts (FP_CLAIMED) belongs to it.
claim_installation() {
    local holder
    [[ -d "$home" && "${FP_CLAIMED:-}" != "$home" ]] || return 0
    exec 9>>"$home/.lock"
    flock 9
    holder=$(cat "$home/.lock")
    if [[ -n "$holder" && "$holder" != "$$" ]] && { tr '\0' ' ' <"/proc/$holder/cmdline"; } 2>/dev/null | grep 'suite\.sh' >/dev/null; then
        fail "Another command is working on this installation (process $holder). Nothing was changed. Try again when it has ended."
    fi
    # The guard of a backup that was killed starts the controllers again. Only then can this command find and stop them.
    exec 8>>"$home/.guard"
    flock -n 8 || { say 'Waiting until everything runs again after a backup that was killed'; flock -w 60 8; } || true
    exec 8>&-
    printf '%s\n' "$$" >"$home/.lock"
    exec 9>&-
    export FP_CLAIMED=$home
}

# Longer than this no pause lasts (seconds). Mail's claims on what it is sending hold for two minutes and are renewed
# every 40 seconds, so they outlast a pause of one minute.
pause_limit=${FP_BACKUP_PAUSE_LIMIT:-60}
paused_at=
# guard_backup PID LIMIT lets everything continue when process PID is killed, and ends the pause after LIMIT seconds
# (0: there is no pause), whatever the copy is waiting for, also when the terminal suspends the command (Ctrl-Z). It
# takes the place of an earlier guard. A command that comes after a killed backup waits for the lock on FP_HOME/.guard,
# which is held until the guard ends.
backup_guard=
guard_backup() {
    local earlier=$backup_guard holder
    holder=$(cat "$home/.lock" 2>/dev/null) || true
    exec 8>>"$home/.guard"
    flock -s 8
    (
        trap - EXIT
        trap '' HUP INT TERM PIPE TSTP TTIN TTOU
        set +e
        [[ -z "$dump_input" ]] || exec {dump_input}>&-
        for ((second = 0; $2 == 0 || second < $2; second++)); do
            kill -0 "$1" || break
            sleep 1
        done
        # Again and again: a pause that took this long can still take effect.
        while unpause_writers; sleep 1; kill -0 "$1"; do :; done
        unpause_writers
        # Docker gives a container ten seconds to stop, so a stop that PID began can still take effect after the first
        # start. A command that did not wait any longer looks after the controllers itself.
        for second in 12 0; do
            [[ "$(cat "$home/.lock")" == "$holder" ]] || break
            start_controllers
            sleep "$second"
        done
    ) </dev/null >/dev/null 2>&1 &
    backup_guard=$!
    exec 8>&-
    [[ -z "$earlier" ]] || { kill -KILL "$earlier"; wait "$earlier"; } 2>/dev/null || true
}
end_guard() {
    [[ -n "$backup_guard" ]] || return 0
    kill -KILL "$backup_guard" 2>/dev/null
    wait "$backup_guard" 2>/dev/null
    backup_guard=
}

# Ends a backup that did not complete, whatever stopped it: everything runs again and the partial backup, which nothing
# can restore, is gone.
abandon_backup() {
    local status=$? running=1
    trap - EXIT
    trap '' HUP INT TERM PIPE TSTP TTIN TTOU
    set +e
    end_guard
    unpause_writers || running=0
    stop_dump
    # An interrupted pause can still take effect.
    sleep 1
    unpause_writers || running=0
    rm -rf -- "$1"
    start_controllers || running=0
    if [[ -n "$paused_at" ]] && ((SECONDS - paused_at >= pause_limit)); then
        cat >&2 <<EOF
Error: The keys and the last changes in the storage could not be copied within $pause_limit seconds, the longest pause.
Make the backup while FuzzyPeanut is stopped, which has no limit: suite.sh stop, suite.sh backup, suite.sh start.
EOF
    fi
    echo 'The backup did not complete and was removed.' >&2
    ((running)) || echo "Some services may still be paused. Run: bash $checkout/$installer/suite.sh start" >&2
    exit "$status"
}

# still_paused STATES ends the backup unless the pause lasts and every service is as STATES says. From the limit on
# services may have written, also before their states were noted; abandon_backup names the limit.
still_paused() {
    local now
    [[ -z "$paused_at" ]] || ((SECONDS - paused_at < pause_limit)) || exit 1
    now=$(writer_states) || fail 'The state of the services could not be read, so the copies may not belong together. Run backup again.'
    [[ "$now" == "$1" ]] ||
        fail 'A service started or continued during the pause, so the copies may not belong together. Run backup again.'
}

backup() {
    local target=${1:-$home/backups/$(date -u +%Y%m%dT%H%M%SZ)} partial paused_for states owner limit=0
    [[ "$pause_limit" =~ ^[1-9][0-9]{0,3}$ ]] || fail 'FP_BACKUP_PAUSE_LIMIT must be a number of seconds from 1 to 9999.'
    [[ -f "$state/directory" ]] || fail 'There is no completed installation to back up.'
    [[ ! -e "$target" ]] || fail "$target already exists."
    partial=$target.partial owner=$(id -u):$(id -g)
    [[ ! -e "$partial" ]] || fail "$partial is left from a backup that was interrupted. Remove it first."
    install -d -m 700 "$(dirname "$target")" "$partial"
    partial=$(cd "$partial" && pwd -P)
    # shellcheck disable=SC2064
    trap "abandon_backup $(printf %q "$partial")" EXIT
    trap 'exit 129' HUP
    trap 'exit 130' INT
    trap 'exit 141' PIPE
    trap 'exit 143' TERM
    say "Backing up to $target"
    database_up
    say 'Copying the object storage while the services run'
    # Only what changes from here on is copied again during the pause.
    copy_objects "$partial"
    # An update, or the operator, has stopped the services: then there is nothing to pause and no limit.
    if [[ -n "$(running_writers)" ]]; then
        stopped_controllers=$(running_controllers)
        guard_backup $$ 0
        stop_controllers
        if migrating; then fail 'An application is being installed or updated. Run backup again when that has ended.'; fi
        read_objects
        say "Pausing the services for at most $pause_limit s"
        paused_at=$SECONDS limit=$pause_limit
        guard_backup $$ "$limit"
        pause_writers
    fi
    states=$(writer_states)
    # Only their state is kept now; they are written after the pause, which therefore does not depend on their size.
    start_dump "$partial/postgres.sql" "$limit" || exit 1
    # Files that vanish make it fail: then a service may have continued, which is the reason to name.
    if ! copy_changes "$partial"; then
        still_paused "$states"
        fail 'The last changes in the object storage could not be copied. Run backup again.'
    fi
    archive_cluster "$partial"
    # Some private files belong to the service accounts, so the archive is written as root in a container. A release
    # installation's verified plan, which names its application versions, belongs to the backup too.
    docker run --rm --network none -v "$home:/home:ro" -v "$partial:/backup" --entrypoint sh "$postgres_image" -ec \
        'umask 077; set -- settings tag state runtime; [ ! -d /home/verified-plan ] || set -- "$@" verified-plan
         tar cf /backup/installation.tar --anchored --exclude=runtime/packages --exclude=runtime/sources -C /home "$@"'
    still_paused "$states"
    if [[ -n "$paused_at" ]]; then
        unpause_writers || fail 'Not every service continued after the pause.'
        paused_for=$((SECONDS - paused_at)) paused_at=
        guard_backup $$ 0
        say "The services continue after a pause of $paused_for s"
    fi
    say 'Copying the databases while the services run'
    finish_dump
    end_guard || true
    start_controllers
    check_copies "$partial"
    # Packages are named by their digest, and nothing removes or changes one: these include all that the databases name.
    archive_packages "$partial"
    docker run --rm --network none -v "$home:/home:ro" -v "$partial:/backup" --entrypoint sh "$postgres_image" -ec \
        'umask 077; cd /home; owner=$1; set --
         for directory in runtime/packages runtime/sources; do [ ! -d "$directory" ] || set -- "$@" "$directory"; done
         [ $# = 0 ] || tar rf /backup/installation.tar "$@" || [ $? = 1 ]
         gzip /backup/installation.tar
         chown "$owner" /backup/installation.tar.gz' sh "$owner"
    gzip "$partial/postgres.sql"
    (cd "$partial" && files=(*) && sha256sum -- "${files[@]}" >SHA256SUMS)
    chmod 600 "$partial"/*
    mv "$partial" "$target"
    trap - EXIT HUP INT TERM PIPE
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
    # What comes next may be older, or an earlier release that takes an existing network as it is. start creates them.
    local network
    for network in mail calendar files-external contacts-migration models; do
        [[ "$(docker network inspect "${project}_$network" --format '{{.Internal}}' 2>/dev/null)" != false ]] ||
            docker network rm "${project}_$network" >/dev/null 2>&1 ||
            echo "Warning: the network ${project}_$network could not be removed and still reaches outside. An earlier release would use it as it is." >&2
    done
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
    # A release installation's application images live in its package store, from which the controller loads them.
    if [[ "$fp_source" == release ]]; then
        require_release_images "$tag" <"$home/verified-plan/plan.json"
        return
    fi
    # Revisions before components/object-storage ran an upstream image of the object storage. On Kubernetes the node held it.
    if git -C "$checkout" cat-file -e "$tag:components/object-storage/Dockerfile" 2>/dev/null; then
        set -- object-storage "$@"
    elif [[ "$FP_TARGET" == compose ]]; then
        image=$(git -C "$checkout" show "$tag:tools/installer/compose.yaml" 2>/dev/null | grep -o 'versity/versitygw@sha256:[0-9a-f]*') || image=
        [[ -z "$image" ]] || docker image inspect "$image" >/dev/null 2>&1 || missing+=("$image")
    fi
    for image in identity "$auth_image" authorization audit registry shell deployment-controller "$@"; do
        docker image inspect "fuzzypeanut-$image:$tag" >/dev/null 2>&1 || missing+=("fuzzypeanut-$image:$tag")
    done
    [[ ${#missing[@]} == 0 ]] || fail "These images of revision $tag are not on this host: ${missing[*]}. Nothing was changed."
}

# The default applications among the records in a list of files. The one of the AI plugin, which outside-access makes, names
# no image of this installer.
recorded_applications() { sed -n '/^state\/workload-ai$/d; s|^state/workload-\([a-z-]*\)$|\1|p'; }

# Fail, changing nothing, unless SOURCE is a complete, readable backup of revision REVISION whose images are present.
check_backup() {
    local source=$1 revision=$2 tag
    [[ -f "$source/SHA256SUMS" ]] || fail "$source is not a complete backup. Nothing was changed."
    (cd "$source" && sha256sum --quiet -c SHA256SUMS) || fail 'The backup failed its checksum verification. Nothing was changed.'
    tag=$(tar xzOf "$source/installation.tar.gz" tag 2>/dev/null) || fail 'The backup cannot be read. Nothing was changed.'
    [[ "$tag" == "$revision" ]] || fail "This backup belongs to revision $tag. Restore it with that revision's own installer. Nothing was changed."
    if [[ "$fp_source" == release ]]; then
        tar xzOf "$source/installation.tar.gz" verified-plan/plan.json | require_release_images "$tag"
        if [[ "$FP_TARGET" == helm ]]; then
            tar xzOf "$source/installation.tar.gz" runtime/sources/official/index.json |
                release_application_images "$(architecture)" "" >/dev/null ||
                fail 'The backup lacks a usable application index. Nothing was changed.'
        fi
    else
        # shellcheck disable=SC2046
        require_images "$tag" $(tar tzf "$source/installation.tar.gz" | recorded_applications)
    fi
    check_objects "$source" || fail 'The storage in the backup is not complete. Nothing was changed.'
}

restore() {
    local source=${1:-}
    [[ -n "$source" && "${2:-}" == --replace-data ]] ||
        fail 'Usage: suite.sh restore BACKUP_DIRECTORY --replace-data [--ignore-revocations] (replaces all data of this installation).'
    source=$(realpath "$source")
    # Everything that can refuse the restore is checked before anything is stopped or deleted.
    check_backup "$source" "$(installer_revision)"
    check_restored_trust "$source" "${3:-}"
    record_cluster
    say "Restoring $source"
    record_revocations
    teardown
    # What an unfinished restore leaves is incomplete. Only a rollback has recorded the revocations before.
    if [[ "${3:-}" == --rolling-back ]]; then echo rollback; else echo restore; fi >"$home/.restoring"
    new_data_mark
    reset_data
    docker run --rm --network none -v "$home:/home" -v "$source/installation.tar.gz:/installation.tar.gz:ro" \
        --entrypoint sh "$postgres_image" -ec \
        'rm -rf /home/runtime /home/state /home/settings /home/tag
         ! tar tzf /installation.tar.gz verified-plan >/dev/null 2>&1 || rm -rf /home/verified-plan
         tar xzpf /installation.tar.gz --same-owner -C /home'

    FP_CONTACTS_MIGRATION=0 FP_FILES_EXTERNAL_STORAGE=0
    # shellcheck disable=SC1091
    source "$settings"
    FP_SUITE_TAG=$(cat "$home/tag")
    renew_due_certificates
    import_images restore
    restore_objects "$source"
    restore_cluster "$source"
    database_up
    # A full-cluster dump always re-creates the connected superuser, which fails harmlessly; any other error stops.
    # The last grep reads everything: with -q it ends at the first match, and pipefail would hide a long list of errors.
    gunzip -c "$source/postgres.sql.gz" | load_database >/dev/null 2>"$home/.restore-errors"
    if grep -v -e 'role "postgres" already exists' -e 'current user cannot be dropped' "$home/.restore-errors" | grep 'ERROR' >/dev/null; then
        cat "$home/.restore-errors" >&2
        fail 'The database restore reported errors. The installation is stopped; rerun restore after fixing the cause.'
    fi
    rm -f "$home/.restore-errors"
    secure_packages
    secure_sources
    # Before anything runs that a revoked key signed.
    carry_revocations
    rm -f "$home/.restoring"
    start_platform
    reconcile_applications
}

# Signed release version this installer installs for APP (pinned by the verified suite.json of a release, or built by
# this checkout), and the version the installation runs.
source_version() {
    if [[ "$fp_source" == release ]]; then
        jq -er --arg app "$1" '.activation[] | select(.application == $app) | .version' "$home/verified-plan/plan.json"
    else
        component_pin "$1" version
    fi
}
# The digest of the signed package of APP that the installed or offered release pins.
pinned_package() {
    jq -er --arg app "$1" '.activation[] | select(.application == $app) | .digest' "$home/verified-plan/plan.json"
}
installed_version() {
    # A release installation keeps no manifest copies; each install and upgrade records the version it activated. An
    # application that was never installed has none.
    if [[ "$fp_source" == release ]]; then cat "$state/active/$1" 2>/dev/null || true; else jq -er .version "$FP_SECRETS_DIR/operator/$1-manifest.json"; fi
}

# Read the current approvals and controller fences before changing the trust or source.
# Refuse to manage third-party installations or silently replace a different installed version.
replacement_plan() {
    local plan plugin app version
    plan=$(registry replacement-plan "$FP_ORGANIZATION" "$fp_target" "$(architecture)" "${@/#/org.fuzzypeanut.}") ||
        fail 'Cannot safely replace these applications. Check their activations, permissions and operator inputs.'
    while read -r plugin version <&3; do
        app=${plugin#org.fuzzypeanut.}
        [[ "$plugin" == "org.fuzzypeanut.$app" && " ${apps[*]} " == *" $app "* ]] ||
            fail "$plugin depends on a release being updated. Manage it separately before updating."
        [[ "$(installed_version "$app")" == "$version" ]] ||
            fail "$app: the installed release differs from the last suite installation."
    done 3< <(jq -r '.retire[] | "\(.pluginId) \(.version)"' <<<"$plan")
    printf '%s\n' "$plan"
}

# Fetches the package of APP that the new release brings and leaves its candidate digest in the array staged.
stage_application() {
    local app=$1 previous=$2 original=$3 plugin="org.fuzzypeanut.$1" version fetch status attempt
    version=$(source_version "$app")
    printf '    %s -> %s\n' "$app" "$version"
    fetch=$(cat /proc/sys/kernel/random/uuid)
    for attempt in $(seq 1 300); do
        status=$(sources source-fetch "$source_name" "$plugin" "$version" "$(architecture)" "$fetch")
        case $(jq -r .state <<<"$status") in
          staged) break ;;
          refused) fail "$app $version was refused by the source: $(jq -r .code <<<"$status")" ;;
        esac
        sleep 2
    done
    staged[$app]=$(jq -er 'select(.state == "staged") | .candidate' <<<"$status") ||
        fail "$app $version was not fetched in time."
    [[ "$previous" != "$version" || "${staged[$app]}" == "$original" ]] ||
        fail "$app: the signed package changed without a new version."
}
# Says why check-replacement-requirements or check-replacement-selections refused: OUTPUT is what it printed, with the
# applications concerned.
refuse_selections() {
    printf '%s\n' "$1" >&2
    case "$1" in
      *DEPENDENCY_MISSING*)
        fail 'An application of this release requires another one that does not run, or not in a suitable version. Enable that one, or disable the applications that require it, then run update again. No applications have been retired.' ;;
      *PROVIDER_RESELECTION_REQUIRED*)
        fail 'An application requires a capability whose selected provider changes release. Disable that application first. Then either return to the default provider under Capability providers and update, or update and select the new release. Enable the application afterwards. No applications have been retired.' ;;
      *CONSUMER_INCOMPATIBLE*)
        fail 'An application requires another version of a capability than its selected provider offers. Disable that application and update. Then select a provider with a suitable version under Capability providers, or return to the default provider, and enable the application. No applications have been retired.' ;;
      *STALE_GENERATION*)
        fail 'The installed applications or their approvals changed during the update. Run update again. No applications have been retired.' ;;
      *) fail 'What the applications of this release require could not be checked. No applications have been retired.' ;;
    esac
}
# Inputs the operator approved for this update with --approve-input PLUGIN:KIND:NAME.
approved_inputs=()
parse_update() {
    while (($#)); do
        [[ "$1" == --approve-input && "${2:-}" =~ ^[a-z0-9]+([.-][a-z0-9]+)*:(egress|secret):[a-z0-9]+(-[a-z0-9]+)*$ ]] ||
            fail 'Usage: suite.sh update [--approve-input PLUGIN:egress|secret:NAME ...]. Nothing was changed.'
        [[ " ${approved_inputs[*]} " != *" $2 "* ]] || fail "$2 is approved twice. Nothing was changed."
        approved_inputs+=("$2")
        shift 2
    done
}
# The KIND:NAME of each approved input of PLUGIN, one on each line.
inputs_of() {
    local input
    for input in "${approved_inputs[@]}"; do
        [[ "${input%%:*}" != "$1" ]] || printf '%s\n' "${input#*:}"
    done
}
# An update never approves an input by itself. NEEDED is what to approve; update prints it after rolling back.
refuse_inputs() {
    if (($#)); then printf '%s\n' "$@"; fi >"$home/.unapproved-inputs"
    fail 'The approved inputs are not exactly those the new releases declare for the first time. No applications have been retired.'
}

# PRD 0102: access to a permission that the new release of an application replaces. The Registry decides from the two signed
# packages (carried-permissions) and answers {review, replacements}. The access is carried over only where the new permissions
# allow no more than the earlier one did. For everything else, review, an administrator decides in the Shell after the update.
# describe_access APP DECISION: a line of the plan, nothing if no permission is replaced.
describe_access() {
    if [[ "$(jq -r .review <<<"$2")" == true ]]; then
        printf '    %s: the new release replaces a permission in a way that needs a decision. This update gives the new one to nobody, so the functions that need it stop for everybody until an administrator decides under Manage plugins.\n' "${1^}"
        return
    fi
    [[ "$(jq '.replacements | length' <<<"$2")" != 0 ]] || return 0
    query_registry "SELECT snapshot FROM organization_policy WHERE organization_id='$FP_ORGANIZATION'" fp_authorization |
        jq -r --arg app "${1^}" --argjson decision "$2" '
            def holders(rules; owners): [rules, (owners | to_entries[] | select(.value) | .key)] | unique | length;
            . as $policy | $decision.replacements | group_by(.from)[] | .[0].from as $from |
            [$policy.entitlements[] | select(.effect == "allow" and .action == $from)] as $rules |
            ($policy.groups | map_values(.allow // [] | index($from) != null)) as $groups |
            ($policy.members | map_values(.scopes.allow // [] | index($from) != null)) as $members |
            "    \($app): \($from) becomes \(map(.action) | unique | join(" and ")). Who has it now keeps the same access: " +
            "groups \(holders($rules[].groupId // empty; $groups)), members named singly \(holders($rules[].actorId // empty; $members))."'
}
# plan_access PLAN: with a published release, whose verified packages are already here, before anything stops. What the
# update then finds must be the same, or it carries nothing over (carry_access). An installation whose database does not
# answer, and a source checkout, which signs its packages during the update, see these lines there.
plan_access() {
    local app version running package decision work shown=
    # Beside the plan, so that the update or the next one removes it.
    work=$(mktemp -d "$home/.update-plan/access.XXXXXXXX")
    for app in $(installed_apps); do
        version=$(jq -er --arg app "$app" '.activation[] | select(.application == $app) | .version' "$1")
        [[ "$(installed_version "$app")" != "$version" ]] || continue
        running=$(query_registry "SELECT jsonb_build_object('manifest',c.manifest,'grants',p.grants,'candidate',p.candidate)
            FROM registry_approval p JOIN registry_candidate c ON c.digest=p.candidate AND c.architecture=p.architecture
            WHERE p.organization='$FP_ORGANIZATION' AND p.plugin='org.fuzzypeanut.$app'" 2>/dev/null) || break
        # Disabled, it is reviewed when it is enabled.
        [[ -n "$running" ]] || continue
        jq .manifest <<<"$running" >"$work/running.json"
        # shellcheck disable=SC2154  # store: release.sh
        package=$(jq -er --arg id "org.fuzzypeanut.$app" --arg version "$version" \
            '.plugins[] | select(.id == $id) | .versions[] | select(.version == $version) | .manifest.digest' "$store/index.json")
        decision=$(docker run --rm --pull never --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
            --user "$(id -u):$(id -g)" -v "$work/running.json:/running.json:ro" -v "$store/blobs/sha256/${package#sha256:}:/release.json:ro" \
            "fuzzypeanut-registry:$FP_SUITE_TAG" carried-permissions /running.json "$(jq -c .grants <<<"$running")" /release.json | jq -ceS .) ||
            { rm -rf -- "$work"; fail "$app: the permissions of the two releases could not be compared. Nothing was changed."; }
        planned_access[$app]="$(jq -r .candidate <<<"$running") $(jq -er --arg app "$app" '.activation[] | select(.application == $app) | .digest' "$1") $decision"
        decision=$(describe_access "$app" "$decision")
        [[ -z "$decision" ]] || shown+="$decision"$'\n'
    done
    rm -rf -- "$work"
    [[ -z "$shown" ]] || { say 'Permissions that this update replaces'; printf '%s' "$shown"; }
}
# carry_access APP RUNNING PACKAGE: before the first application is retired. A failure restores the backup, policy included.
carry_access() {
    local app=$1 plugin="org.fuzzypeanut.$1" errors attempt decision outcome
    errors=$(mktemp)
    for attempt in $(seq 1 15); do
        if decision=$(registry carried-permissions "$FP_ORGANIZATION" "$plugin" "$3" "$(architecture)" 2>"$errors"); then break; fi
        # Authorization has not received every earlier report about this application. A late one could undo the change.
        grep -qw PERMISSIONS_PENDING "$errors" ||
            { cat "$errors" >&2; rm -f "$errors"; fail "$app: the permissions of the two releases could not be compared. No applications have been retired."; }
        decision='{"review":true,"replacements":[]}'
        (( attempt > 1 )) || say "$app: waiting until Authorization has received every earlier report about its permissions"
        (( attempt == 15 )) || sleep 2
    done
    rm -f "$errors"
    decision=$(jq -ceS . <<<"$decision")
    [[ "$(jq -c '[.review, (.replacements | length)]' <<<"$decision")" != '[false,0]' ]] || return 0
    if [[ -z "${planned_access[$app]:-}" ]]; then
        describe_access "$app" "$decision"
    elif [[ "${planned_access[$app]}" != "$2 $3 $decision" ]]; then
        decision='{"review":true,"replacements":[]}'
    fi
    if [[ "$(jq -r .review <<<"$decision")" == false ]]; then
        outcome=$(operator authorization authorization carry-permissions fp.installer "$FP_ORGANIZATION" "$plugin" "$3" \
            "$(jq -c .replacements <<<"$decision")" | jq -r .carried) || outcome=
        case "$outcome" in
          true) say "$app: who had the earlier permission has the new one"; return ;;
          false) ;;
          *) fail "$app: the access could not be carried over. No applications have been retired." ;;
        esac
    fi
    # administration_notice names it at the end of the update.
    say "$app: nobody gets the new permission in this update. An administrator decides under Manage plugins"
    printf '%s\n' "$app" >>"$home/.undecided-access"
}

# Stateful releases cannot be upgraded in place. Stage the whole affected group
# before withdrawing anything, retire consumers first, then install in suite order. PRD 0095 R-20: a disabled application stays
# disabled and is enabled later at the new release. An application whose new release requires one that does not run
# could not be installed; it did not run before either, unless that requirement is new, and becomes disabled too.
replace_applications() {
    local plan=$1 plugin app previous original request fence generation attempt retirement outcome checked
    local errors input accepted unapproved=
    local -a order=()
    local -A staged=() approved=() off=()
    local -a retiring=() disabled=() held=() selected=() needed=()
    generation=$(jq -er '.generation' <<<"$plan")
    while read -r plugin previous original <&3; do
        app=${plugin#org.fuzzypeanut.}
        approved[$app]=$(jq -cer --arg id "$plugin" '.retire[] | select(.pluginId == $id) | .grants' <<<"$plan")
        retiring+=("$app")
        stage_application "$app" "$previous" "$original"
    done 3< <(jq -r '.retire[] | "\(.pluginId) \(.version) \(.candidate)"' <<<"$plan")
    (( ${#retiring[@]} == $(jq -er '.retire | length' <<<"$plan") )) || fail 'Incomplete application replacement plan.'
    while read -r plugin <&3; do
        app=${plugin#org.fuzzypeanut.}
        disabled+=("$app")
        off[$plugin]=1
        # Of two packages with one version, enabling it takes the one that the new release pins.
        stage_application "$app" '' ''
    done 3< <(jq -r '.disabled[].pluginId' <<<"$plan")
    errors=$(mktemp)
    # Providers come first in apps, so a consumer sees whether its provider will run.
    for app in "${apps[@]}"; do
        [[ -n "${approved[$app]:-}" ]] || continue
        plugin="org.fuzzypeanut.$app"
        # Inputs this release newly declares are named on standard error unless the operator approved exactly those.
        accepted=$(inputs_of "$plugin")
        if ! checked=$(registry check-replacement "$FP_ORGANIZATION" "$plugin" "${staged[$app]}" "$(architecture)" "$generation" \
            "$(jq -Rnc '[inputs | select(. != "")]' <<<"$accepted")" 2>"$errors"); then
            grep -q INPUTS_UNAPPROVED "$errors" || {
                cat "$errors" >&2
                fail "$app $(source_version "$app") cannot be installed with the existing approval. No applications have been retired."
            }
            unapproved=1
            accepted=$(sed -n "s/^${plugin//./\\.}:\(\(egress\|secret\):[a-z0-9-]*\)\r\{0,1\}$/\1/p" "$errors")
        fi
        while read -r input; do
            [[ -z "$input" ]] || needed+=("$plugin:$input")
        done <<<"$accepted"
        # The update is refused below; what the application requires is unknown.
        [[ -z "$unapproved" ]] || continue
        # What the installation approves: decided here, while the Registry still knows the approved release.
        approved[$app]=$(jq -ce .grants <<<"$checked")
        [[ "$(jq '.missing | length' <<<"$checked")" == 0 ]] || off[$plugin]=1
        while read -r original; do
            [[ -z "${off[$original]:-}" ]] || off[$plugin]=1
        done < <(jq -r '.requires[]' <<<"$checked")
        [[ -z "${off[$plugin]:-}" ]] || held+=("$app")
    done
    rm -f "$errors"
    # Only an application that runs has an approval to complete. One that is disabled is reviewed when it is enabled.
    for input in "${approved_inputs[@]}"; do
        app=${input%%:*}
        app=${app#org.fuzzypeanut.}
        [[ -n "${approved[$app]:-}" ]] || unapproved=1
    done
    [[ -z "$unapproved" ]] || refuse_inputs "${needed[@]}"
    # All packages together, in the order of their installation: an application that this update does not change may lack
    # its own requirement, or require an earlier version of another.
    for app in "${apps[@]}"; do
        plugin="org.fuzzypeanut.$app"
        [[ -n "${approved[$app]:-}" ]] || continue
        if [[ -n "${off[$plugin]:-}" ]]; then order+=("$plugin="); else order+=("$plugin=${staged[$app]}"); fi
    done
    (( ${#order[@]} == 0 )) ||
        checked=$(registry check-replacement-requirements "$FP_ORGANIZATION" "$(architecture)" "$generation" "${order[@]}" 2>&1) ||
        refuse_selections "$checked"
    for app in "${retiring[@]}" "${disabled[@]}"; do
        operator_inputs "$app"
        prepare_image "$app"
    done
    (( ${#held[@]} == 0 )) ||
        say "This update switches off: ${held[*]}. Each requires an application that does not run"
    # All packages together. An application that is switched off is listed without a package: it neither requires nor
    # provides anything after the update.
    for app in "${retiring[@]}"; do
        plugin="org.fuzzypeanut.$app"
        if [[ -z "${off[$plugin]:-}" ]]; then selected+=("$plugin=${staged[$app]}"); else selected+=("$plugin="); fi
    done
    checked=$(registry check-replacement-selections "$FP_ORGANIZATION" "$(architecture)" "$generation" "${selected[@]}" 2>&1) ||
        refuse_selections "$checked"
    for app in "${retiring[@]}"; do
        plugin="org.fuzzypeanut.$app"
        # Switched off, it is reviewed when it is enabled.
        [[ -n "${off[$plugin]:-}" ]] ||
            carry_access "$app" "$(jq -er --arg id "$plugin" '.retire[] | select(.pluginId == $id) | .candidate' <<<"$plan")" "${staged[$app]}"
    done
    for app in "${retiring[@]}"; do
        plugin="org.fuzzypeanut.$app"
        request=$(jq -er --arg id "$plugin" '.retire[] | select(.pluginId == $id) | .requestId' <<<"$plan")
        fence=$(jq -er --arg id "$plugin" '.retire[] | select(.pluginId == $id) | .fence' <<<"$plan")
        generation=$(registry revoke-approval "$FP_ORGANIZATION" "$plugin" "$generation" | jq -er .generation)
        retirement=$(cat /proc/sys/kernel/random/uuid)
        [[ -n "${off[$plugin]:-}" ]] ||
            registry uninstall-retain "$FP_ORGANIZATION" "$plugin" "$retirement" "$fp_target" "$generation" --replacing >/dev/null
        # On Kubernetes cleanup is complete only once the deleted Deployment's Pods have terminated.
        for attempt in $(seq 1 90); do
            if outcome=$(controller reconcile-connected "$fp_target" "$FP_ORGANIZATION" "$request" "$fence" 2>&1); then
                fail "$app: the retired workload was still allowed to run."
            fi
            [[ "$outcome" == *HANDOFF_DENIED* ]] || fail "$app: the retired workload did not stop: $outcome"
            # Only revoked, not uninstalled, an application is disabled: the administrator can enable it.
            [[ -z "${off[$plugin]:-}" ]] || break
            registry uninstall-retain "$FP_ORGANIZATION" "$plugin" "$retirement" "$fp_target" "$generation" --replacing |
                jq -e '.state == "uninstalled" and .data == "retained"' >/dev/null && break
            (( attempt < 90 )) || fail "$app: uninstall did not retain its data."
            sleep 2
        done
    done
    (( ${#retiring[@]} == 0 )) || say 'Retired the affected applications and retained their data'
    for app in "${disabled[@]}" "${held[@]}"; do
        registry replace-disabled "$FP_ORGANIZATION" "org.fuzzypeanut.$app" "${staged[$app]}" "$(architecture)" >/dev/null ||
            fail "$app: the new release cannot replace the disabled application."
        mark "active/$app" "$(source_version "$app")"
    done
    for app in "${apps[@]}"; do
        [[ -n "${approved[$app]:-}" && -z "${off[org.fuzzypeanut.$app]:-}" ]] || continue
        # Use the normal signed-source receipt so later controller cleanup follows the new fence.
        mark "request/$app" "$(cat /proc/sys/kernel/random/uuid)"
        source_install "$app" --replacement "${staged[$app]}" "${approved[$app]}"
        { read -r fence; read -r _; read -r request; } <"$state/workload-$app"
        registry inspect-execution "$FP_ORGANIZATION" "$request" "$fence" |
            jq -e --arg candidate "${staged[$app]}" '.candidate == $candidate' >/dev/null ||
            fail "$app: the activated release differs from the one staged before retirement."
    done
    # Uninstalled, it can be installed from the Available view, at the version the new release brings.
    while read -r plugin <&3; do
        app=${plugin#org.fuzzypeanut.}
        [[ ! -f "$state/active/$app" ]] || mark "active/$app" "$(source_version "$app")"
        say "$app is not installed and was skipped"
    done 3< <(jq -r '.absent[]' <<<"$plan")
    for app in "${disabled[@]}"; do
        say "$app stays disabled. Enable $(source_version "$app") in the Administrative Shell when you need it."
    done
    for app in "${held[@]}"; do
        say "$app is now disabled, because an application that it requires is. Enable that one first, then $app $(source_version "$app"), in the Administrative Shell."
    done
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
    refuse_unfinished_restore
    rm -f "$home/.unapproved-inputs" "$home/.undecided-access"
    local -A planned_access=()
    old=$(cat "$home/tag")
    new=$(installer_revision)
    [[ "$old" != "$new" ]] || { echo "Already up to date ($new)."; return; }
    # Decision Q8: an installation whose applications were staged directly, before the local source, is not
    # migrated. Back it up, remove it and install this release, then restore the applications' data.
    [[ -f "$state/source" ]] ||
        fail 'This installation predates installing applications from a source and cannot be updated in place. Back it up, then reinstall (INSTALL.md, section 10). Nothing was changed.'
    # PRD 0040 R-12: the first-party plugins moved from org.example to org.fuzzypeanut. A plugin ID cannot change in
    # place, because its database, approval, grants and routes belong to the ID, so such an installation reinstalls.
    local app
    for app in $(installed_apps); do
        [[ "$(jq -r .id "$FP_SECRETS_DIR/operator/$app-manifest.json" 2>/dev/null)" != org.example.* ]] ||
            fail 'This installation runs the applications under the earlier org.example namespace and cannot be updated in place. Back it up, then reinstall (INSTALL.md, section 10). Nothing was changed.'
    done
    # A failed update returns to revision $old with its own installer and images, so both must be here first.
    if [[ "$fp_source" == release ]]; then
        [[ -f "$home/installers/$old/fuzzypeanut-installer.tar.gz" ]] ||
            fail "Rolling back a failed update needs the installer of $old, which this installation did not keep in $home/installers. Nothing was changed."
    else
        git -C "$checkout" cat-file -e "$old^{commit}" 2>/dev/null ||
            fail "Rolling back a failed update needs the installed revision $old in this checkout. Fetch it, then run update again. Nothing was changed."
    fi
    # shellcheck disable=SC2046
    require_images "$old" $(installed_apps)
    if [[ "$fp_source" == release ]]; then
        # The new release is fetched, verified and loaded by digest, building nothing; its plan is prepared beside
        # the installed one and replaces it only once the backup is complete.
        rm -rf -- "$home/.update-plan"
        install -d -m 700 "$home/.update-plan"
        ( export FP_SUITE_TAG=$new; release_fetch "$home/.update-plan" )
        FP_SUITE_TAG=$new plan_access "$home/.update-plan/verified-plan/plan.json"
    else
        ( export FP_SUITE_TAG=$new; build_images )
    fi
    target="$home/backups/before-update-$new-$(date -u +%Y%m%dT%H%M%SZ)"
    # An update interrupted while backing up leaves only a partial backup, which nothing can restore.
    rm -rf -- "$home"/backups/before-update-*.partial
    printf '%s %s %s\n' "$old" "$new" "$target" >"$home/update-in-progress"
    say 'Stopping FuzzyPeanut for the update'
    # errexit is ignored inside a subshell used as a condition, so the status is taken afterwards instead.
    local status=0
    set +e
    ( set -e
        quiesce
        # Before anything asks the database, which may have refused, and before the backup: an earlier installer that a
        # rollback uses may not renew them, so all of them get their full 90 days.
        say 'Renewing the certificates'
        certificates reissue 91
        sync_secrets
        backup "$target"
    )
    status=$?
    set -e
    if [[ $status != 0 ]]; then
        echo 'The update could not begin; starting the installation from before it again.' >&2
        rollback_update
        fail "Update to $new did not begin, for the reason above. Nothing was lost."
    fi
    say "Updating $old -> $new"
    set +e
    ( set -e
        export FP_SUITE_TAG=$new
        # A release installation now runs the new release's verified plan (its versions and image digests); on Helm
        # import_images loads the node from it, and the chart runs its references.
        if [[ "$fp_source" == release ]]; then
            rm -rf -- "$home/verified-plan"
            mv "$home/.update-plan/verified-plan" "$home/verified-plan"
            rm -rf -- "$home/.update-plan"
        fi
        import_images
        operator identity identity migrate >/dev/null
        operator "${auth_services[0]}" "$auth_db" migrate >/dev/null
        operator authorization authorization migrate >/dev/null
        operator audit audit migrate >/dev/null
        registry migrate >/dev/null
        printf '%s\n' "$new" >"$home/tag"
        start_platform
        # These fences still authorize the previous builds until their replacements are approved.
        reconcile_applications "$old"
        say 'Upgrading applications whose signed release changed'
        changed=()
        for app in "${apps[@]}"; do
            [[ "$(installed_version "$app")" == "$(source_version "$app")" ]] || { changed+=("$app"); continue; }
            [[ "$fp_source" == release ]] || continue
            # The same version must be the same signed package: one signed with a key this release drops would be
            # withdrawn. Only a disabled or withdrawn application has no execution to compare.
            [[ -f "$state/workload-$app" ]] || continue  # never installed
            { read -r fence; read -r _; read -r request; } <"$state/workload-$app"
            if ! running=$(registry inspect-execution "$FP_ORGANIZATION" "$request" "$fence" 2>"$home/.registry-error"); then
                grep -qw EXECUTION_FENCE_INVALID "$home/.registry-error" ||
                    { cat "$home/.registry-error" >&2; fail "$app: the Registry could not say which package runs."; }
                # Withdrawn because its publisher key was revoked (R-18), it would stay withdrawn after this update.
                if running=$(registry replacement-plan "$FP_ORGANIZATION" "$fp_target" "$(architecture)" "org.fuzzypeanut.$app" \
                    2>"$home/.registry-error"); then
                    ! jq -e --arg id "org.fuzzypeanut.$app" 'any(.retire[]; .pluginId == $id and .withdrawn)' <<<"$running" >/dev/null ||
                        fail "$app $(source_version "$app"): its publisher key was revoked, and the new release has no new version of it."
                    # Disabled, it must be the pinned package too, or its key may be the one that is dropped.
                    ! jq -e --arg id "org.fuzzypeanut.$app" --arg pinned "$(pinned_package "$app")" \
                        'any(.disabled[]; .pluginId == $id and .candidate != $pinned)' <<<"$running" >/dev/null || changed+=("$app")
                else
                    grep -qwE 'ACTIVATION_REQUIRED|APPROVAL_REQUIRED' "$home/.registry-error" ||
                        { cat "$home/.registry-error" >&2; fail "$app: the Registry could not say why it does not run."; }
                fi
                continue
            fi
            [[ "$(jq -r .candidate <<<"$running")" == "$(pinned_package "$app")" ]] ||
                fail "$app $(source_version "$app"): the new release pins another package under the installed version."
        done
        if (( ${#changed[@]} )); then
            replacements=$(replacement_plan "${changed[@]}")
        fi
        secure_packages
        # A new index key (R-11, docs/release-keys.md) re-signs the index and is configured for the source here.
        index_fingerprint
        if [[ "$fp_source" == release ]]; then
            # The new release's committed publisher keys (R-11) are trusted beside the old ones, which signed the
            # applications that still run. Revoking a key withdraws everything it signed at once.
            release_trust add
            release_py source "$(id -u)" "$(architecture)"
            release_py approvals "$(id -u)"
        else
            publish "${replacements:-}"
        fi
        secure_sources
        configure_source
        if (( ${#changed[@]} )); then
            replace_applications "$replacements"
        elif (( ${#approved_inputs[@]} )); then
            refuse_inputs
        fi
        # Only now does nothing depend on a key that the new release no longer commits. A refused input stops before this.
        [[ "$fp_source" != release ]] || release_trust revoke
        rm -f "$state/directory"
        directory
    )
    status=$?
    set -e
    if [[ $status != 0 ]]; then
        echo 'The update failed; stopping it and restoring the installation from before it.' >&2
        quiesce
        rollback_update
        rm -f "$home/.undecided-access"
        echo "Error: Update to $new failed and was rolled back to $old. Nothing was lost." >&2
        unapproved_notice "$new"
        exit 1
    fi
    mv -f "$home/update-in-progress" "$home/last-update"
    administration_notice
    unstarted=0
    finish "Updated to $new" ". The backup from before the update is $target; suite.sh rollback returns to it." || unstarted=$?
    return "$unstarted"
}

# Records the keys that a rollback keeps revoked (carried, set by rollback_update), as the last step before the teardown,
# so that a refused rollback leaves no record. Also when there are none: interrupted once the database is gone, a second
# rollback then knows that nothing was revoked.
record_revocations() {
    [[ -n "${carried:-}" ]] || return 0
    printf '%s\n' "$carried" >"$home/revoked-publishers.json.partial"
    mv "$home/revoked-publishers.json.partial" "$home/revoked-publishers.json"
}

# After a refusal of the approved inputs: what to review, and the command that approves it. The command names this
# installer, because an installer from before --approve-input drops the option when it hands over to this one.
unapproved_notice() {
    local input command="bash $checkout/$installer/suite.sh update"
    [[ -f "$home/.unapproved-inputs" ]] || return 0
    if [[ -s "$home/.unapproved-inputs" ]]; then
        printf '\nRelease %s declares these inputs for the first time. INSTALL.md says what each one allows:\n\n' "$1" >&2
        while read -r input; do
            printf '  %s\n' "$input" >&2
            command+=" --approve-input $input"
        done <"$home/.unapproved-inputs"
        printf '\nAn update never approves them by itself. To approve exactly these and update, run:\n\n  %s\n' "$command" >&2
    else
        printf '\nRelease %s needs no approval of a new input for the applications that run. Those that a disabled application declares are reviewed when an administrator enables it. To update, run:\n\n  %s\n' "$1" "$command" >&2
    fi
    rm -f "$home/.unapproved-inputs"
}

# Return to the installation from before the last (or an unfinished) update. Data changed since that update is lost.
# Whether the backup can be restored (readable, of the earlier revision, its images present, that revision's
# installer available) is checked before anything is stopped, so a refused rollback leaves what runs untouched.
# The backup also holds the publisher trust from before the update (PRD 0095 R-19). A key that the update only dropped
# is trusted again, because the earlier release's applications need it. A key that was revoked for good stays revoked;
# if it signed the earlier release, whose applications could then not run, a rollback on request is refused.
# Applications that did not start afterwards set unstarted to finish's status.
# --ignore-revocations goes back without reading or keeping any revocation, for a database that cannot be read.
# The same holds after an unfinished restore of another backup, whose database can lack the keys, the journal or both.
# renewable_backup SUITE: whether the installer SUITE can bring back $target. One from before certificates were renewed at
# a restore deletes the current data first and then cannot start with expired certificates.
renewable_backup() {
    [[ -d "$target" ]] && ! grep -q '^renew_due_certificates()' "$1" || return 0
    docker run --rm --network none --tmpfs /owner -v "$target/installation.tar.gz:/installation.tar.gz:ro" \
        -v "$checkout/$installer/certificates.py:/certificates.py:ro" --entrypoint sh "$python_image" -ec \
        'tar xzf /installation.tar.gz -C /owner --strip-components=1 --exclude=runtime/packages --exclude=runtime/sources runtime
         python -B /certificates.py check 0' >/dev/null
}
rollback_update() {
    local carried='' unfinished='' record old new target tooling signer named trusted requested=1 revoked='{}' status=0 revocations=$home/revoked-publishers.json
    local -a action
    local start='bash tools/installer/suite.sh start' expired_backup
    record=$(cat "$home/update-in-progress" 2>/dev/null || cat "$home/last-update" 2>/dev/null) ||
        fail 'There is no update to roll back.'
    read -r old new target <<<"$record"
    expired_backup="The certificates in the backup from before the update have expired, and the installer of $old cannot renew them, so $old could not start. Nothing was changed."
    [[ ! -f "$home/update-in-progress" ]] || requested=0
    if [[ -d "$target" ]]; then
        check_backup "$target" "$old"
        action=(restore "$target" --replace-data --rolling-back)
    elif [[ -f "$home/update-in-progress" && "$(cat "$home/tag")" == "$old" ]]; then
        # The update stopped before its backup was complete, so it had changed nothing but stopping the installation.
        # shellcheck disable=SC2046
        require_images "$old" $(installed_apps)
        action=(start)
    else
        fail "The backup from before the update, $target, is missing. Nothing was changed."
    fi
    # Of rollback itself, the record tells what was revoked; of restore, nothing does. A mark that says neither counts as
    # restore.
    if [[ -f "$home/.restoring" ]]; then
        unfinished=restore
        [[ "$(cat "$home/.restoring")" != rollback ]] || unfinished=rollback
    fi
    # Starting it would run on incomplete data, whatever the operator accepts about the revocations.
    [[ -z "$unfinished" || ${action[0]} == restore ]] ||
        fail 'A restore did not finish, so the data is incomplete, and the update stopped before it had a backup to return to. Nothing was started. Run restore with a complete backup.'
    if [[ "${1:-}" == --ignore-revocations ]]; then
        rm -f "$revocations"
        carried='{}'  # so that it can be run again if it is interrupted
        echo 'Warning: publisher keys revoked since the update started are trusted again. Revoke them again in the Administrative Shell, under Publishers.' >&2
    elif [[ ${action[0]} == start ]]; then
        # No data is replaced, so no key returns.
        [[ -f "$revocations" ]] || carried='{}'
    elif [[ "$unfinished" == restore ]]; then
        fail "An earlier restore did not finish, so the Registry's database can be incomplete, and a rollback could trust a revoked publisher key again. Nothing was rolled back. To go back anyway, run: suite.sh rollback --ignore-revocations"
    else
        # Read even while the tag is still the old one: an earlier rollback, or a restore in between, may have started
        # the platform, and an administrator may have revoked a key since. For the same reason the record of an earlier
        # rollback stands alone only if the data is gone or that rollback did not finish.
        if revoked=$(revoked_publishers compromised "$new"); then
            [[ ! -f "$revocations" ]] || revoked=$(jq -c --slurpfile earlier "$revocations" '$earlier[0] + .' <<<"$revoked")
        elif [[ -f "$revocations" ]] && { [[ "$unfinished" == rollback ]] || ! database_exists; }; then
            revoked=$(cat "$revocations")
        else
            fail "The Registry's database cannot be read, so a rollback could trust a revoked publisher key again. Nothing was rolled back. To go back anyway, run: suite.sh rollback --ignore-revocations"
        fi
        if [[ "$fp_source" == release ]]; then
            signer=$(tar -xzOf "$home/installers/$old/fuzzypeanut-installer.tar.gz" "$official" | jq -er .publisher.keyId) ||
                fail "The installer of $old kept in $home/installers cannot be read. Nothing was changed."
            if jq -e --arg key "$signer" 'has($key)' <<<"$revoked" >/dev/null; then
                [[ -f "$home/update-in-progress" ]] ||
                    fail "Refused: the publisher key $signer, which signed $old, was revoked. The applications of $old could not run. Update to a newer release instead. Nothing was changed."
                echo "Warning: the publisher key $signer, which signed $old, was revoked. Its applications stay withdrawn until an update succeeds." >&2
            fi
        fi
        carried=$revoked
    fi
    # The earlier installer's start may not renew certificates.
    [[ ${action[0]} != start ]] || renew_due_certificates stop
    if [[ "$(installer_revision)" == "$old" ]]; then
        if [[ ${action[0]} == restore ]]; then
            restore "${action[@]:1}"
        else
            start_platform
            reconcile_applications
        fi
    elif [[ "$fp_source" == release ]]; then
        # The earlier release's own installer, kept by this installation, brings it back, with no network. It is
        # unpacked and checked before anything is stopped.
        tooling=$(dirname "$checkout")/$old
        release_previous "$old"
        renewable_backup "$tooling/$installer/suite.sh" || fail "$expired_backup"
        record_revocations
        teardown
        # An earlier installer's restore does not record that it deletes the data, and may not make a new mark.
        [[ ${action[0]} != restore ]] || { echo rollback >"$home/.restoring"; new_data_mark; }
        # The earlier start refuses while an update is recorded as unfinished; here it changed nothing but stopping.
        [[ ${action[0]} != start ]] || rm -f "$home/update-in-progress"
        env -u FP_SUITE_TAG bash "$tooling/$installer/suite.sh" "${action[@]}" || status=$?
        [[ $status == 0 || $status == 75 ]] || fail "Returning to release $old failed; run rollback again."
        echo "Use the installer of $old from now on: bash $tooling/$installer/suite.sh"
        start="bash $tooling/$installer/suite.sh start"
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
        renewable_backup "$tooling/checkout/$installer/suite.sh" || {
            git -C "$checkout" worktree remove --force "$tooling/checkout"
            rmdir "$tooling"
            fail "$expired_backup"
        }
        record_revocations
        teardown
        [[ ${action[0]} != restore ]] || { echo rollback >"$home/.restoring"; new_data_mark; }
        # The earlier start refuses while an update is recorded as unfinished; here it changed nothing but stopping.
        [[ ${action[0]} != start ]] || rm -f "$home/update-in-progress"
        env -u FP_SUITE_TAG bash "$tooling/checkout/$installer/suite.sh" "${action[@]}" || status=$?
        git -C "$checkout" worktree remove --force "$tooling/checkout"
        rmdir "$tooling"
        [[ $status == 0 || $status == 75 ]] || fail "Returning to revision $old failed; run rollback again."
        start="git checkout $old && bash tools/installer/suite.sh start"
    fi
    # An earlier installer may not know the record, so it is applied, and thereby checked, here too.
    carry_revocations
    # Nobody revoked these here, and the failed update did not get that far.
    named=$(named_publishers "$new") || named='[]'
    if [[ "$named" != '[]' ]]; then
        trusted=$(query_registry "SELECT string_agg(key,', ') FROM registry_authority CROSS JOIN LATERAL jsonb_each(trust)
            WHERE value->>'status'='active' AND '$named'::jsonb ? key") || trusted=$(jq -r 'join(", ")' <<<"$named")
        [[ -z "$trusted" ]] ||
            echo "Warning: release $new names this publisher key as compromised, but this installation still trusts it: $trusted. Revoke it in the Administrative Shell, under Publishers (docs/release-keys.md, Revoking the publisher key)." >&2
    fi
    rm -f "$home/update-in-progress" "$home/last-update" "$revocations" "$home/.restoring"
    unstarted=0
    finish "Rolled back to $old" . "$start" || unstarted=$?
    # PRD 0095 R-13. The rollback of a failed update loses nothing, and says so itself.
    [[ "$requested" != 1 ]] || echo 'Changes made after that update are lost: this is the data from before it.'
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

# Waits until HOST, a running application workload, reports healthy. One that is missing or stopped cannot.
workload_ready() {
    local attempt workload
    for attempt in $(seq 1 60); do
        workload=$(docker inspect "$1" --format '{{.State.Status}}{{if .State.Health}} {{.State.Health.Status}}{{end}}') || return 1
        case $workload in
          running|'running healthy') return 0 ;;
          running*|created|restarting*) sleep 2 ;;
          *) return 1 ;;
        esac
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
        docker network rm "${project}_mail" "${project}_calendar" "${project}_files-external" \
            "${project}_contacts-migration" "${project}_models" >/dev/null 2>&1 || true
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
# mirror copies a release and touches no runtime, so it needs no cluster.
if [[ "$fp_source" == release && "${1:-}" =~ ^(install|restore|mirror)$ ]]; then release_preflight "$1"; fi
if [[ "$FP_TARGET" == helm && "${1:-}" != mirror ]]; then
    # shellcheck source=tools/installer/kubernetes.sh
    source "$installer/kubernetes.sh"
    bind_cluster "${1:-}"
fi
if [[ "$fp_source" == release ]]; then
    # shellcheck source=tools/installer/release.sh
    source "$installer/release.sh"
    case "${1:-}" in
      build-images) fail "A published release builds nothing; its installer loads the release's images by digest. Nothing was changed." ;;
    esac
fi

case "${1:-}" in
  install | backup | restore | update | rollback | start | stop | remove | reissue-certificates | renew-data-mark) claim_installation ;;
esac
case "${1:-}" in
  install | start | mail-servers | files-external-storage | contacts-migration | \
    contacts-migration-access) hold_repairs ;;
esac
case "${1:-}" in
  install)
    preflight
    [[ -f "$state/directory" ]] || identity_preflight
    install -d -m 700 "$home"
    if [[ ! -f "$settings" ]]; then
        printf 'FP_ORGANIZATION=%q\nFP_APP_HOST=%q\nFP_ADMIN_HOST=%q\nFP_APP_PORT=%q\nFP_ADMIN_PORT=%q\nFP_BIND=%q\nFP_MAIL_PUBLIC_HOSTS=%q\nFP_FILES_EXTERNAL_STORAGE=%q\nFP_COMPOSE_OVERRIDE=%q\nFP_MAIL_SUBNET=%q\nFP_CALENDAR_SUBNET=%q\nFP_FILES_EXTERNAL_SUBNET=%q\nFP_CONTACTS_MIGRATION=%q\nFP_CONTACTS_MIGRATION_SUBNET=%q\nFP_TARGET=%q\nFP_CTR=%q\nFP_POD_CIDR=%q\nFP_IDENTITY=%q\nFP_OIDC_ISSUER=%q\nFP_OIDC_CLIENT_ID=%q\nFP_OIDC_EGRESS=%q\nFP_OIDC_STEP_UP_ACR=%q\n' \
            "$FP_ORGANIZATION" "$FP_APP_HOST" "$FP_ADMIN_HOST" "$FP_APP_PORT" "$FP_ADMIN_PORT" "$FP_BIND" "$FP_MAIL_PUBLIC_HOSTS" "$FP_FILES_EXTERNAL_STORAGE" \
            "${FP_COMPOSE_OVERRIDE:-}" "${FP_MAIL_SUBNET:-}" "${FP_CALENDAR_SUBNET:-}" "${FP_FILES_EXTERNAL_SUBNET:-}" \
            "$FP_CONTACTS_MIGRATION" "${FP_CONTACTS_MIGRATION_SUBNET:-}" "$FP_TARGET" "$FP_CTR" "$FP_POD_CIDR" \
            "$FP_IDENTITY" "$FP_OIDC_ISSUER" "$FP_OIDC_CLIENT_ID" "$FP_OIDC_EGRESS" "$FP_OIDC_STEP_UP_ACR" >"$settings"
    fi
    [[ -f "$home/tag" ]] || printf '%s\n' "$FP_SUITE_TAG" >"$home/tag"
    if [[ -f "$state/directory" ]]; then
        echo 'FuzzyPeanut is already installed. Use start, stop, status or health.'
        exit 0
    fi
    # Scratch files an interrupted run left behind.
    rm -rf "$home"/.artifact.* "$home"/.Dockerfile.* "$home"/.layout.*
    if [[ "$fp_source" == release ]]; then
        done_stage release || { release_fetch "$home"; mark release "$release_version"; }
    else
        build_images
    fi
    import_images
    done_stage initialized || { initialize; mark initialized; }
    done_stage databases || { databases; mark databases; }
    bootstrap
    say 'Starting the platform'
    rm -f "$home/.restoring"
    start_platform
    source_applications
    enrollment_notice
    ;;
  start)
    [[ ! -f "$home/update-in-progress" ]] ||
        fail 'An update did not finish. Run update to restore the installation from before it, or rollback.'
    [[ -f "$state/directory" ]] || fail 'FuzzyPeanut is not installed. Run install first.'
    refuse_unfinished_restore
    # A backup that was killed leaves services paused.
    unpause_writers || fail 'Some services are paused and do not continue.'
    start_platform
    reconcile_applications
    certificate_warning
    finish Started ". Workspace: https://$FP_APP_HOST:$FP_APP_PORT"
    ;;
  stop)
    stop_applications
    platform_stop
    echo 'Stopped. All data is retained.'
    ;;
  status)
    [[ ! -f "$state/directory" ]] || follow_workloads
    show_status
    [[ ! -f "$state/directory" ]] || certificate_warning
    ;;
  health)
    [[ ! -f "$state/initialized" ]] || certificates check 0 >/dev/null ||
        fail 'A certificate has expired, so services refuse each other. Run: bash tools/installer/suite.sh reissue-certificates'
    check_shells
    # The Shells answer without asking the services behind them.
    platform_ready 15
    echo 'Identity, Authorization and sign-in are ready.'
    missing=$(missing_applications) || fail 'The installed applications could not be listed.'
    sort_missing "$missing"
    [[ -z "$unfinished" ]] || echo "Still being set up, so not running yet: $unfinished." >&2
    [[ -z "$waiting$broken" ]] || echo "Not set up: $waiting${waiting:+${broken:+, }}$broken. start does not change that; see INSTALL.md, Troubleshooting." >&2
    [[ -z "$stopped" ]] || fail "Installed but not running: $stopped. To start them: bash tools/installer/suite.sh start"
    [[ -z "$broken" ]] || fail "Installed but not running: $broken."
    if [[ -z "$waiting$unfinished" ]]; then echo 'Every installed application is running.'; else echo 'Every other installed application is running.'; fi
    certificate_warning
    ;;
  renew-data-mark)
    [[ -f "$state/directory" ]] || fail 'FuzzyPeanut is not installed. Run install first.'
    [[ ! -f "$home/update-in-progress" ]] ||
        fail 'An update did not finish. Run update to restore the installation from before it, or rollback.'
    refuse_unfinished_restore
    [[ "$(installer_revision)" == "$FP_SUITE_TAG" ]] ||
        fail "This is the installer of $(installer_revision), but $FP_SUITE_TAG is installed. Use the installer of $FP_SUITE_TAG. Nothing was changed."
    unpause_writers || fail 'Some services are paused and do not continue.'
    earlier=$(data_mark)
    # Applications ask for the mark when they start.
    quiesce
    # Whatever happens to the mark, the suite starts again. The check below then reports the failure.
    (new_data_mark) || true
    start_platform
    reconcile_applications
    [[ "$(data_mark)" != "$earlier" ]] || fail 'The mark could not be renewed. The applications have the earlier one and do not know that older data was put back. Run the command again.'
    finish 'The applications know now that older data was put back' .
    ;;
  reissue-certificates)
    [[ -z "${2:-}" || "${2:-}" == --if-due ]] || fail 'Usage: suite.sh reissue-certificates [--if-due]'
    [[ -f "$state/directory" ]] || fail 'There is no installation to reissue certificates for.'
    [[ ! -f "$home/update-in-progress" ]] ||
        fail 'An update did not finish. Run update to restore the installation from before it, or rollback.'
    refuse_unfinished_restore
    [[ "$(installer_revision)" == "$FP_SUITE_TAG" ]] ||
        fail "This is the installer of $(installer_revision), but $FP_SUITE_TAG is installed. Use the installer of $FP_SUITE_TAG, or run update with a newer installer, which renews the certificates too. Nothing was changed."
    if [[ "${2:-}" == --if-due ]] && no_certificate_due "$certificate_days"; then
        echo "No certificate expires within $certificate_days days. Nothing was changed."
        exit 0
    fi
    no_certificate_due 0 || true
    unpause_writers || fail 'Some services are paused and do not continue.'
    # Stopped first, as in renew_due_certificates. 91 days is longer than any of them lasts, so all are renewed.
    quiesce
    # Whatever happens to the renewal, the suite starts again. The check below then reports the failure.
    certificates reissue 91 || echo 'The certificates could not be renewed; starting again.' >&2
    start_platform
    reconcile_applications
    certificates check 80 >/dev/null || fail 'A certificate was not renewed.'
    echo 'Every certificate was renewed and is valid for 90 days.'
    finish 'Restarted the services and applications' .
    ;;
  mail-servers)
    # Approve private IMAP/SMTP servers for Mail (INSTALL.md, "Connecting a private mail server"), replacing any earlier
    # list, then restart Mail so it loads them. Mail must be able to reach them from its egress network; on Helm the
    # chart's mail-destinations policy admits each server's network on its IMAP and SMTP ports.
    [[ -f "$state/workload-mail" ]] || fail 'Mail is not installed. Run install first.'
    follow_workloads
    [[ -f "${2:-}" ]] || fail 'Usage: suite.sh mail-servers FILE'
    scope=$(controller application-scope "$FP_ORGANIZATION" org.fuzzypeanut.mail | tr -d '\r')
    docker run --rm -i --network none -e FP_TARGET -v "$FP_SECRETS_DIR:/owner" \
        -v "$checkout/$installer/configure.py:/configure.py:ro" \
        "$python_image" python -B /configure.py mail-servers "$scope" "$(id -u)" <"$2"
    if [[ "$fp_target" == kubernetes ]]; then
        # configure.py validated the list. The chart reads the approved networks from state on every later release.
        jq -c '[.servers[] | {cidr: .network, ports: ([.imap.port, .smtp.port] | unique)}]' "$2" >"$state/mail-egress.json.partial"
        mv "$state/mail-egress.json.partial" "$state/mail-egress.json"
        release true
    fi
    { read -r fence; read -r host; read -r request; } <"$state/workload-mail"
    sync_inputs
    stop_workload mail
    reconcile_connected "$request" "$fence" ||
        fail 'Mail did not restart. See suite.sh status.'
    workload_ready "$host" || fail 'Mail did not become ready. See suite.sh status.'
    echo 'Mail restarted with the approved servers.'
    ;;
  files-external-storage)
    # Approve S3-compatible external storage for Files (INSTALL.md, "External storage for Files"), replacing any earlier
    # list and its credentials, then restart Files so it loads them.
    [[ -f "$state/workload-files" ]] || fail 'Files is not installed. Run install first.'
    follow_workloads
    [[ -f "${2:-}" ]] || fail 'Usage: suite.sh files-external-storage FILE'
    [[ "$FP_FILES_EXTERNAL_STORAGE" == 1 ]] ||
        echo 'Files cannot reach it yet. To allow it, run: bash tools/installer/suite.sh outside-access files-external-storage on' >&2
    scope=$(controller application-scope "$FP_ORGANIZATION" org.fuzzypeanut.files | tr -d '\r')
    docker run --rm -i --network none -e FP_TARGET -v "$FP_SECRETS_DIR:/owner" \
        -v "$checkout/$installer/configure.py:/configure.py:ro" "$python_image" \
        python -B /configure.py files-external-storage "$scope" "$(id -u)" <"$2"
    { read -r fence; read -r host; read -r request; } <"$state/workload-files"
    sync_inputs
    stop_workload files
    reconcile_connected "$request" "$fence" ||
        fail 'Files did not restart. See suite.sh status.'
    workload_ready "$host" || fail 'Files did not become ready. See suite.sh status.'
    echo 'Files restarted with the approved external storage.'
    ;;
  contacts-migration)
    # Approve the sources Contacts may import from and their OAuth clients (INSTALL.md, "Direct imports into Contacts"),
    # replacing any earlier ones, then restart Contacts so it loads them.
    [[ -f "$state/workload-contacts" ]] || fail 'Contacts is not installed. Run install first.'
    [[ -f "${2:-}" ]] || fail 'Usage: suite.sh contacts-migration FILE'
    follow_workloads
    contacts_migration_approved || fail 'Contacts has no approved import inputs yet. Nothing was changed.'
    scope=$(controller application-scope "$FP_ORGANIZATION" org.fuzzypeanut.contacts | tr -d '\r')
    pinned=$(docker run --rm -i --network none -e FP_TARGET -e FP_ORGANIZATION -e FP_APP_HOST -e FP_APP_PORT \
        -v "$FP_SECRETS_DIR:/owner" -v "$checkout/$installer/configure.py:/configure.py:ro" "$python_image" \
        python -B /configure.py contacts-migration "$scope" "$(id -u)" <"$2")
    if [[ "$fp_target" == kubernetes ]]; then
        # The chart reads the pinned addresses from state on every later release.
        printf '%s\n' "$pinned" >"$state/contacts-migration-egress.json.partial"
        mv "$state/contacts-migration-egress.json.partial" "$state/contacts-migration-egress.json"
        release true
    fi
    stop_workload contacts
    start_application contacts
    echo 'Contacts restarted with the approved import sources.'
    [[ "$FP_CONTACTS_MIGRATION" == 1 ]] ||
        echo 'Contacts cannot reach them yet. To allow it, run: bash tools/installer/suite.sh contacts-migration-access on'
    ;;
  contacts-migration-access)
    # Allow or end Contacts' network access to the approved import sources, and save the choice for every later start,
    # update and release. Safe to repeat, also after an interruption.
    [[ "${2:-}" =~ ^(on|off)$ ]] || fail 'Usage: suite.sh contacts-migration-access on|off'
    [[ ! -f "$home/update-in-progress" ]] || fail 'An update did not finish. Run update or rollback first. Nothing was changed.'
    [[ -f "$state/workload-contacts" ]] || fail 'Contacts is not installed. Run install first.'
    follow_workloads
    contacts_migration_approved || fail 'Contacts has no approved import inputs yet. Nothing was changed.'
    save_setting FP_CONTACTS_MIGRATION "$([[ "$2" == on ]] && echo 1 || echo 0)"
    apply_outside_access contacts
    start_application contacts
    if [[ "$2" == on ]]; then
        echo 'Contacts may reach the import sources approved with suite.sh contacts-migration FILE.'
    else
        echo 'Contacts can no longer reach any import source. The approved sources stay on file.'
    fi
    ;;
  outside-access)
    # Show, allow or end the network access of Mail, Files, Calendar and AI to servers outside this installation, and save
    # the choice for every later start, update and release (INSTALL.md, "Access to servers outside"). Safe to repeat,
    # also after an interruption.
    [[ -f "$state/directory" ]] || fail 'FuzzyPeanut is not installed. Run install first.'
    if (( $# == 1 )); then show_outside_access; exit 0; fi
    usage='Usage: suite.sh outside-access [mail-public-hosts on|off | files-external-storage on|off | calendar-subscriptions FILE|off | calendar-subscriptions add|remove HOST | model-servers FILE|off]'
    if (( $# == 4 )) && [[ "$2" == calendar-subscriptions && "$3" =~ ^(add|remove)$ ]]; then server=${4#https://} server=${server%/}; else (( $# == 3 )) && server= || fail "$usage"; fi
    case $2 in
      mail-public-hosts) app=mail setting=FP_MAIL_PUBLIC_HOSTS ;;
      files-external-storage) app=files setting=FP_FILES_EXTERNAL_STORAGE ;;
      calendar-subscriptions) app=calendar setting= ;;
      model-servers) app=ai setting= ;;
      *) fail "$usage" ;;
    esac
    [[ "$3" =~ ^(on|off)$ || -n "$server" ]] || [[ -z "$setting" && -f "$3" ]] || fail "$usage"
    [[ -n "$setting" || "$3" != on ]] || fail "$usage"
    claim_installation
    [[ ! -f "$home/update-in-progress" ]] || fail 'An update did not finish. Run update or rollback first. Nothing was changed.'
    refuse_unfinished_restore
    [[ "$(installer_revision)" == "$FP_SUITE_TAG" ]] ||
        fail "This is the installer of $(installer_revision), but $FP_SUITE_TAG is installed. Use the installer of $FP_SUITE_TAG. Nothing was changed."
    # AI comes from the Administrative Shell, before or after its servers are listed.
    title=${app^}; [[ "$app" != ai ]] || title=AI
    [[ "$app" == ai || -f "$state/workload-$app" ]] || fail "$title is not installed. Nothing was changed."
    hold_repairs
    installs=$(installed_workloads) || fail 'The platform did not answer. Nothing was changed.'
    if [[ "$app" == ai ]] && workload=$(grep ' org\.fuzzypeanut\.ai$' <<<"$installs" | tail -1); then
        read -r request fence _ <<<"$workload"
        record_workload ai "$request" "$fence" || fail 'AI is being installed now. Run the same command again in a moment. Nothing was changed.'
        # An installation that waited for the network of the model servers goes on by itself.
        complete=$(query_registry "SELECT registry_provisioning_complete(organization,request_id,snapshot) FROM registry_intent
            WHERE organization='$FP_ORGANIZATION' AND request_id='$request'") || fail 'The platform did not answer. Nothing was changed.'
    fi
    follow_workloads
    scope=$(controller application-scope "$FP_ORGANIZATION" "org.fuzzypeanut.$app" </dev/null | tr -d '\r')
    if [[ "$app" == ai && "$fp_target" != kubernetes ]]; then
        if [[ "$3" == off ]] && ! model_servers_used; then
            # An interrupted first list can leave a network. Docker keeps it while a container uses it.
            docker network rm "${project}_models" >/dev/null 2>&1 || true
            show_outside_access | grep "^$2 "
            exit 0
        fi
        open=0
        [[ "$3" == off ]] || ! jq -e '.allowPublicHosts == true or (.servers // []) != []' "$3" >/dev/null 2>&1 || open=1
        model_network_free "$open"
        # The first list: whether the host still has an address range shows before anything is saved.
        made=
        if ! docker network inspect "${project}_models" >/dev/null 2>&1; then
            egress_network ai models "$open" "${FP_MODELS_SUBNET:-}" ||
                fail 'The network for the model servers could not be made. Set FP_MODELS_SUBNET to a free range for this command. Nothing was changed.'
            made=1
        fi
    fi
    if [[ -z "$setting" ]]; then
        change=()
        if [[ -n "$server" ]]; then
            servers= change=("$3" "https://$server")
            if [[ "$3" == add ]]; then
                address=$(server_address "${server%:*}") || fail "No address was found for ${server%:*}. Nothing was changed."
                echo "${server%:*} has the address $address now."
                change+=("$address")
            fi
        elif [[ "$3" == off ]]; then servers=$([[ "$app" == ai ]] && echo '{}' || echo '{"destinations": []}'); else servers=$(cat "$3"); fi
        docker run --rm -i --network none -e FP_TARGET -e FP_POD_CIDR -v "$FP_SECRETS_DIR:/owner" \
            -v "$checkout/$installer/configure.py:/configure.py:ro" "$python_image" python -B /configure.py \
            "$2" "$scope" "$(id -u)" "${change[@]}" <<<"$servers" >"$state/$2.json.partial" ||
            { rm -f "$state/$2.json.partial"; [[ -z "${made:-}" ]] || docker network rm "${project}_models" >/dev/null; exit 1; }
        [[ "$app" != ai || -z "${FP_MODELS_SUBNET:-}" ]] || save_setting FP_MODELS_SUBNET "$FP_MODELS_SUBNET"
        mv "$state/$2.json.partial" "$state/$2.json"
    else
        save_setting "$setting" "$([[ "$3" == on ]] && echo 1 || echo 0)"
        [[ "$app" != mail ]] || configure mail-public-hosts "$scope" "$(id -u)"
    fi
    apply_outside_access "$app"
    if [[ "${complete:-t}" != t ]]; then
        echo 'The installation of AI goes on by itself. It may then reach:'
    elif grep -q " org.fuzzypeanut.$app\$" <<<"$installs"; then
        start_application "$app"
        echo "$title restarted. It may now reach:"
    else
        echo "$title is not running here (not installed, or disabled), so nothing was started. Once it runs, it may reach:"
    fi
    show_outside_access | grep "^$2 "
    ;;
  grant-administration)
    # Give the first administrator an application's administrative permissions, as a new installation does (INSTALL.md,
    # section 7). For an installation from before the installer knew them: update leaves an organization's policy alone.
    [[ -f "$state/directory" ]] || fail 'FuzzyPeanut is not installed. Run install first.'
    [[ ! -f "$home/update-in-progress" ]] || fail 'An update did not finish. Run update or rollback first. Nothing was changed.'
    [[ " ${apps[*]} " == *" ${2:-none} "* ]] || fail "Usage: suite.sh grant-administration APPLICATION, one of: ${apps[*]}"
    installs=$(installed_workloads) || fail 'The installed applications could not be listed. Nothing was changed.'
    grep -q " org\.fuzzypeanut\.$2\$" <<<"$installs" || fail "$2 is not installed and enabled. Nothing was changed."
    grant_administration "$2"
    ;;
  sync-sources)
    # A local directory source an operator added below FP_HOME/runtime/sources becomes file:///sources/NAME/ in the
    # Administrative Shell. Compose reads that directory directly; Kubernetes reads a copy in the cluster.
    [[ -f "$state/directory" ]] || fail 'FuzzyPeanut is not installed. Run install first.'
    secure_sources
    echo 'The local sources are up to date in the platform.'
    ;;
  build-images)
    # Only build (or keep) this checkout's images, as install would, for example to share them between CI jobs.
    preflight
    install -d -m 700 "$home"
    build_images
    ;;
  mirror)
    [[ "$fp_source" == release ]] || fail 'mirror copies a published release; run it with the installer from that release.'
    preflight
    shift
    release_mirror "$@"
    ;;
  forward) forward ;;
  update)
    shift
    parse_update "$@"
    if [[ "$fp_source" == release ]]; then release_update; else update; fi
    ;;
  rollback)
    rollback_update "${2:-}"
    exit "$unstarted"
    ;;
  backup)
    backup "${2:-}"
    certificate_warning
    ;;
  restore)
    restore "${2:-}" "${3:-}" "${4:-}"
    # The rollback that runs this checks at its own end, and names the right installer.
    [[ "${4:-}" == --rolling-back ]] || finish 'Restore complete' .
    ;;
  renew-enrollment)
    [[ -f "$state/enrollment" ]] || fail 'There is no installation to renew enrollment for.'
    actor=$(cat "$state/administrator")
    pending=$(mktemp "$FP_SECRETS_DIR/credentials/.enrollment-renewal.XXXXXXXX")
    docker run --rm --network none -v "$pending:/invitation" "$python_image" python -c \
        'import os, secrets, sys; from pathlib import Path; p=Path("/invitation"); p.write_text(secrets.token_urlsafe(32)); os.chown(p,int(sys.argv[1]),999); p.chmod(0o640)' "$(id -u)"
    if ! operator_file "$pending" identity identity \
        operator installer bootstrap-enrollment "$actor" "$FP_IDENTITY" /enrollment/invitation >/dev/null; then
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
        operator installer recover-account "$actor" "$FP_IDENTITY" /enrollment/invitation); then
        rm -f "$pending"
        fail 'Identity refused recovery; nothing was changed.'
    fi
    if [[ "$FP_IDENTITY" == oidc ]]; then
        # PRD 0041: the account's provider binding is disabled; there are no native credentials to retire. The
        # invitation binds whichever provider identity accepts it; recovering the provider account is the provider's.
        mv -f "$pending" "$FP_SECRETS_DIR/credentials/enrollment-invitation"
        cat <<EOF

The first administrator is contained: every session and device credential is revoked and the account's identity
provider sign-in no longer works. Give the owner this one-time recovery link privately. It expires in one hour.
Opening it signs in at the identity provider, and the identity that signs in becomes the administrator's:

  https://$FP_ADMIN_HOST:$FP_ADMIN_PORT/#invitation=$(cat "$FP_SECRETS_DIR/credentials/enrollment-invitation")

If it expires, run recover-administrator again.
EOF
        exit 0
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
  *) sed -n '2,12p' "$0" >&2; exit 2 ;;
esac
