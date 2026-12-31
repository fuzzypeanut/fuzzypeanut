#!/usr/bin/env bash
# Signed Mail, Files and Office interoperability qualification on an isolated Compose installation.
# Run from the platform checkout using pinned Mail and Files plus Documents, Spreadsheets and
# Presentations resource providers (prds/files-capabilities.md, flows 1-6). Builds the platform and all five
# applications from the suite pins and platform checkout (Cargo limited to FP_CARGO_JOBS, default 4), signs and stages each package,
# approves them for one organization, activates Mail, Files, then the three Office providers, delivers each
# application's operator inputs through the deployment controller, enables the recipient directory, and drives
# Chromium through the real Shell with two synthetic members against a synthetic TLS mail server and a disposable
# S3-compatible store. Synthetic identities, mail, files and documents only.
#
# Leaves persistent owner-dev, other projects and other containers untouched. Set FP_MX_QUAL_KEEP=1 to keep the
# disposable installation for inspection; remove it with `files-interop.sh down STATE_DIR`.
set -euo pipefail
umask 077
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
project=fp-mx-qual
python_image=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
postgres_image=postgres@sha256:6ffe8a1f493d046f17c6ba72238347d9b9c63bf90d1dd385ecee394942eaf8bc
browser_image=${FP_TEST_BROWSER_IMAGE:-fuzzypeanut-shell-browser:controlled-0004}
export FP_QUAL_TAG=${FP_MX_QUAL_TAG:-$(git rev-parse --short HEAD)}
# Select the same native OCI platform in the CLI and the running Registry.
export FP_QUAL_ARCH
FP_QUAL_ARCH=$(docker version --format '{{.Server.Arch}}')
case "$FP_QUAL_ARCH" in amd64|arm64) ;; *) echo "Unsupported architecture $FP_QUAL_ARCH" >&2; exit 1 ;; esac
export FP_DOCKER_GROUP
FP_DOCKER_GROUP=$(stat -c '%g' /var/run/docker.sock)
if [[ "${1:-}" == down ]]; then state=${2:?Supply the state directory}; else state=${FP_MX_QUAL_STATE:-$(mktemp -d /tmp/fp-mx-qual.XXXXXXXX)}; fi
export FP_SECRETS_DIR="$state/secrets"
evidence=${FP_MX_QUAL_EVIDENCE:-$state/evidence}
export FP_CONNECTED_ID=${FP_CONNECTED_ID:-$(printf '%064d' 0)}
storage_volume=fp-mx-qual-storage
dc() { docker compose -p "$project" -f components/deploy/compose.yaml -f components/deploy/owner-dev.compose.yaml \
    -f components/deploy/owner-dev-sharing.compose.yaml -f tools/distribution/files-interop.compose.yaml "$@"; }
operator() {
    local service=$1 database=$2
    shift 2
    dc run --no-deps --rm -T -v "$FP_SECRETS_DIR/operator:/bootstrap:ro" -e "FP_DATABASE_URL_FILE=/bootstrap/$database-url" "$service" "$@"
}
mail_configure() { docker run --rm --network none -v "$FP_SECRETS_DIR:/owner" -v "$here:/signed:ro" "$python_image" python -B /signed/configure.py "$@"; }
files_configure() { docker run --rm --network none -v "$FP_SECRETS_DIR:/owner" -v "$files_here:/signed:ro" "$python_image" python -B /signed/configure.py "$@"; }
office_configure() { docker run --rm --network none -v "$FP_SECRETS_DIR:/owner" -v "$here:/signed:ro" "$python_image" python -B /signed/office.py "$@"; }
office_apps=(documents spreadsheets presentations)
# Rust build stages get CARGO_BUILD_JOBS from a disposable copy of each Dockerfile; the checkout is not changed.
build() {
    local tag=$1 dockerfile=$2 context=$3 copy
    shift 3
    copy=$(mktemp "$state/Dockerfile.XXXXXX")
    sed -E "s/^(FROM .* AS [A-Za-z0-9_-]+)\$/\1\nENV CARGO_BUILD_JOBS=${FP_CARGO_JOBS:-4}/" "$dockerfile" >"$copy"
    docker build -q "$@" -f "$copy" -t "$tag" "$context" >/dev/null
    rm -f "$copy"
}
step() { printf '\n== %s\n' "$*"; }
pass() { printf 'PASS %s\n' "$*" | tee -a "$evidence/qualification.txt"; }
teardown() {
    for container in $(docker ps -aq --filter "label=fuzzypeanut.io/execution" --filter "network=${project}_connected"); do
        docker rm -f "$container" >/dev/null
    done
    dc down --volumes --remove-orphans >/dev/null 2>&1 || true
    docker volume rm "$storage_volume" >/dev/null 2>&1 || true
    docker network rm "${project}_externalnet" >/dev/null 2>&1 || true
    docker run --rm --network none -v "$state:/fixture" --entrypoint sh "$postgres_image" -ec 'find /fixture -mindepth 1 -delete'
    rmdir "$state"
}
if [[ "${1:-}" == down ]]; then teardown; exit 0; fi
source tools/installer/components.sh
unset FP_COMPONENT_DIR_MAIL FP_COMPONENT_DIR_FILES FP_COMPONENT_DIR_FP_AUTH
unset FP_COMPONENT_DIR_DOCUMENTS FP_COMPONENT_DIR_SPREADSHEETS FP_COMPONENT_DIR_PRESENTATIONS
export XDG_CACHE_HOME="$state/cache"
declare -A plugin_root
for app in fp-auth mail files "${office_apps[@]}"; do
    plugin_root[$app]=$(component_source "$app")
done
here=${plugin_root[mail]}/tests/signed
files_here=${plugin_root[files]}/tests/signed
declare -A host=()
# After a failure: why Mail's background work stands still, if it does. These lines name no member and hold no content.
background_access() {
    (( $? )) && [[ -n "${host[mail]:-}" ]] || return 0
    echo 'What Mail says about its background access:' >&2
    { docker logs "${host[mail]}" 2>&1 | grep -F 'mail background access:' || echo '(nothing)'; } | tail -5 >&2
}
if [[ "${FP_MX_QUAL_KEEP:-0}" != 1 ]]; then trap 'background_access; teardown' EXIT; else echo "State: $state"; trap background_access EXIT; fi
mkdir -p "$evidence"

step "Build platform and application images ($FP_QUAL_TAG)"
build "fp-mx-qual-fp-auth:$FP_QUAL_TAG" "${plugin_root[fp-auth]}/Dockerfile" "${plugin_root[fp-auth]}"
for component in identity authorization audit gateway deployment-controller object-storage; do
    build "fp-mx-qual-$component:$FP_QUAL_TAG" "components/$component/Dockerfile" "components/$component"
done
build "fp-mx-qual-registry:$FP_QUAL_TAG" components/registry/Dockerfile .
build "fp-mx-qual-shell:$FP_QUAL_TAG" components/shell/Dockerfile . --build-arg "FP_GATEWAY_IMAGE=fp-mx-qual-gateway:$FP_QUAL_TAG"
for app in mail files "${office_apps[@]}"; do
    directory=${plugin_root[$app]}
    build "fp-mx-qual-$app:$FP_QUAL_TAG" "$directory/Dockerfile" "$directory"
    build "fp-mx-qual-$app-web:$FP_QUAL_TAG" "$directory/Web.Dockerfile" "$directory"
done
reference() { local r; r="docker.io/$(docker image inspect "fp-mx-qual-$1:$FP_QUAL_TAG" --format '{{index .RepoDigests 0}}')"; [[ "$r" == *@sha256:* ]]; echo "$r"; }
declare -A image
for app in mail files "${office_apps[@]}"; do image[$app]=$(reference "$app"); echo "$app image ${image[$app]}"; done

step "Bootstrap the isolated platform"
mkdir -p "$FP_SECRETS_DIR"
docker run --rm --network none -v "$FP_SECRETS_DIR:/owner" -v "$PWD/components/deploy/owner-dev-secrets.py:/generate.py:ro" \
    "$python_image" python /generate.py "$(id -u)" "$(id -g)"
docker run --rm --network none -v "$FP_SECRETS_DIR:/owner" "$python_image" python -c '
import os
from pathlib import Path
for role in ("app", "admin"):
    path = Path("/owner", role, "gateway.json")
    text = path.read_text().replace(":18443", ":48443").replace(":18444", ":48444")
    stat = path.stat(); path.write_text(text); os.chown(path, stat.st_uid, stat.st_gid)'
# The Registry's key for its reports to Authorization (PRD 0102). Without the file the Registry does not start.
docker run --rm --network none -v "$FP_SECRETS_DIR:/owner" -v "$PWD/tools/installer/configure.py:/configure.py:ro" \
    "$python_image" python -B /configure.py permission-events
mkdir -p "$FP_SECRETS_DIR/application-inputs"
chmod 0750 "$FP_SECRETS_DIR/application-inputs"
mail_configure publisher
mail_configure fixture-names
mail_configure mailserver
files_configure storage
office_configure broker
docker volume create "$storage_volume" >/dev/null
docker run --rm --network none -v "$storage_volume:/data" --entrypoint sh "$postgres_image" -ec \
    'mkdir -p /data/fuzzypeanut-files && chown -R 999:999 /data && chmod 0700 /data'
dc up -d --wait postgres
network="${project}_postgres"
provision() {
    docker run --rm --network "$network" --user 999:999 --entrypoint sh -v "$FP_SECRETS_DIR/operator:/bootstrap:ro" \
        -v "$PWD/components/deploy/helm/fuzzypeanut/provision-db.sh:/provision.sh:ro" "$postgres_image" -ec '
        export PGHOST=postgres PGSSLMODE=verify-full PGSSLROOTCERT=/bootstrap/ca.crt PGUSER=postgres PGPASSWORD="$(cat /bootstrap/admin-password)"
        for service in "$@"; do sh /provision.sh "$service" "/bootstrap/$service-migration-password" "/bootstrap/$service-runtime-password" >/dev/null; done' sh "$@"
}
provision identity fp_auth authorization audit registry
operator identity identity migrate
operator fp-auth fp_auth migrate
operator authorization authorization migrate
operator audit audit migrate
operator registry registry catalog migrate
for key in owner-app owner-admin owner-accounts fp.local.provider fp.authorization; do
    operator identity identity workload-key admit qualification "$key" "/bootstrap/$key.pub" >/dev/null
done
for key in owner-app owner-admin owner-delegate owner-registry-authorization; do
    operator authorization authorization workload-key admit qualification "$key" "/bootstrap/$key.pub" >/dev/null
done
operator audit audit workload-key admit qualification owner-admin /bootstrap/owner-admin.pub >/dev/null
operator identity identity operator qualification add-provider fp_auth urn:fp:auth:local fp.local.provider >/dev/null
operator identity identity operator qualification enable-provider fp_auth >/dev/null
actor=$(operator identity identity operator qualification create-user 'Interoperability qualification owner')
dc run --no-deps --rm -T -v "$FP_SECRETS_DIR/operator:/bootstrap:ro" -v "$FP_SECRETS_DIR/credentials:/enrollment:ro" \
    -e FP_DATABASE_URL_FILE=/bootstrap/identity-url identity operator qualification bootstrap-enrollment "$actor" fp_auth /enrollment/enrollment-invitation >/dev/null
docker run --rm --network none -v "$FP_SECRETS_DIR/operator:/bootstrap" "$python_image" python -c '
import json, os, sys
from pathlib import Path
p = Path("/bootstrap"); actor = sys.argv[1]; org = "owner-development"
actions = [a for a in json.loads((p/"actions.json").read_text()) if a != "org.fuzzypeanut.calendar.read"]
entitlements = [dict(actorId=actor, action=a, effect="allow", resource=dict(organizationId=org,
    owner="fp.audit" if a == "platform.audit.read" else "fp.authorization",
    type="platform.audit" if a == "platform.audit.read" else "platform.organization",
    id="records" if a == "platform.audit.read" else org, capabilityVersion="1.0.0")) for a in actions]
(p/"policy.json").write_text(json.dumps(dict(organization={"allow": actions}, members={actor: {"scopes": {"allow": actions}}},
    groups={}, entitlements=entitlements)))
os.chown(p/"policy.json", int(sys.argv[2]), 999); (p/"policy.json").chmod(0o640)' "$actor" "$(id -u)"
operator authorization authorization install-policy qualification owner-development 0 /bootstrap/policy.json >/dev/null
admit_registry_keys() {
    local org=$1 key
    for key in owner-app owner-admin; do
        operator registry registry catalog controller-key admit-gateway "$key" "$org" default "/bootstrap/$key.pub" >/dev/null
    done
    operator registry registry catalog controller-key admit owner-controller "$org" default /bootstrap/owner-controller.pub >/dev/null
    operator registry registry catalog controller-key admit-activator owner-activator "$org" default /bootstrap/owner-activator.pub >/dev/null
}
admit_registry_keys owner-development
operator registry registry catalog controller-key admit-admin owner-registry owner-development default /bootstrap/owner-registry.pub >/dev/null
operator registry registry catalog trust 0 /bootstrap/publisher-trust.json >/dev/null
dc up -d --wait postgres identity fp-auth admin-auth authorization audit registry app admin activator mailserver storage
FP_CONNECTED_ID=$(docker network inspect "${project}_connected" --format '{{.Id}}')
mailnet=$(docker network inspect "${project}_mailnet" --format '{{.Id}}')
storagenet=$(docker network inspect "${project}_storagenet" --format '{{.Id}}')
# Files' external storage profile (PRD 0048 increment 2): an internal network with no member, as the installer makes it.
docker network inspect "${project}_externalnet" >/dev/null 2>&1 || docker network create --internal "${project}_externalnet" >/dev/null
externalnet=$(docker network inspect "${project}_externalnet" --format '{{.Id}}')
pass "isolated Compose platform bootstrapped from this checkout ($FP_QUAL_TAG) with its own project, ports, address ranges and secrets"

step "Stage and verify the signed packages"
stage() {
    local app=$1 image=$2 version=$3 artifact container
    artifact=$(mktemp -d "$state/artifact.XXXXXX")
    container=$(docker create --network none "fp-mx-qual-$app-web:$FP_QUAL_TAG" /unused)
    docker cp "$container:/dist/main.js" "$artifact/main.js" >/dev/null
    docker rm "$container" >/dev/null
    docker save "fp-mx-qual-$app:$FP_QUAL_TAG" | docker run --rm -i --network none --user "$(id -u):$(id -g)" \
        -v "$FP_SECRETS_DIR/packages:/packages" --entrypoint tar "$postgres_image" --skip-old-files -xf - -C /packages \
        --strip-components=2 --no-same-owner blobs/sha256
    if [[ "$app" == mail || "$app" == files ]]; then
        docker run --rm --network none -v "$FP_SECRETS_DIR:/owner" -v "$artifact:/artifacts:ro" -v "${plugin_root[$app]}:/app:ro" \
            -e FP_PUBLISHER_KEY=/owner/ca/publisher.key "$python_image" sh -ec '
            python -B /app/package.py /owner "$1" /artifacts/main.js /owner/operator/publisher-trust.json "$3" >/dev/null' sh "$image" "$(id -u)" "$version"
    else
        # The Office packagers take the blob directory, image, module, signing key and output manifest.
        docker run --rm --network none -v "$FP_SECRETS_DIR:/owner" -v "$artifact:/artifacts:ro" -v "${plugin_root[$app]}:/app:ro" "$python_image" sh -ec '
            rm -f "/owner/operator/$3-manifest.json"
            python -B /app/package.py /owner/packages "$1" /artifacts/main.js /owner/ca/publisher.key "/owner/operator/$3-manifest.json" \
                --version "$2" --key-id org.fuzzypeanut.fixture-key >/dev/null
            printf "{\"grants\":[\"org.fuzzypeanut.%s.personal\"],\"frontend\":true}" "$3" >"/owner/operator/$3-approval.json"' sh "$image" "$version" "$app"
    fi
    docker run --rm --network none -v "$FP_SECRETS_DIR:/owner" "$python_image" sh -ec '
        chown -R "$1:999" /owner/operator/$2-manifest.json /owner/operator/$2-approval.json /owner/packages
        chmod 0640 /owner/operator/$2-manifest.json /owner/operator/$2-approval.json' sh "$(id -u)" "$app"
    operator registry registry catalog stage "/bootstrap/$app-manifest.json" /packages "$FP_QUAL_ARCH" | jq -er .candidate
}
declare -A candidate
for app in "${office_apps[@]}" files mail; do
    version=$(component_pin "$app" version)
    candidate[$app]=$(stage "$app" "${image[$app]}" "$version")
    echo "$app candidate ${candidate[$app]}" | tee -a "$evidence/candidates.txt"
done
for app in files "${office_apps[@]}"; do
    contract=contracts/capabilities/office-resources.openapi.json
    if [[ "$app" == files ]]; then contract="${plugin_root[files]}/files-resources.openapi.json"; fi
    version=$(jq -er '.info.version' "$contract")
    digest=$(sha256sum "$contract")
    jq -se --arg c "org.fuzzypeanut.$app.resources" --arg version "$version" --arg digest "sha256:${digest%% *}" '
        (.[0].capabilities.provided | any(.id == $c and .version == $version and .contract.digest == $digest)) and
        (.[1].capabilities.consumed | any(.id == $c and .optional == true and .contract.digest == $digest))' \
        "$FP_SECRETS_DIR/operator/$app-manifest.json" "$FP_SECRETS_DIR/operator/mail-manifest.json" >/dev/null ||
        { echo "$app and Mail must agree on the signed resources contract for $version." >&2; exit 1; }
done
pass "Registry verified five publisher signatures. The four provider versions and their optional Mail bindings match the resource contracts."
bash tools/installer/tests/check-office-packages.sh "$FP_SECRETS_DIR/operator"

step "Provision the application databases"
mail_configure database
files_configure database
for app in "${office_apps[@]}"; do office_configure database "$app"; done
provision mail files "${office_apps[@]}"
for app in mail files "${office_apps[@]}"; do
    docker run --rm --network "$network" --read-only --cap-drop ALL --security-opt no-new-privileges \
        -v "$FP_SECRETS_DIR/operator/$app-url:/bootstrap/url:ro" -v "$FP_SECRETS_DIR/operator/ca.crt:/bootstrap/ca.crt:ro" \
        -e FP_DATABASE_URL_FILE=/bootstrap/url "fp-mx-qual-$app:$FP_QUAL_TAG" migrate >/dev/null
done

step "Approve all five applications for one organization"
handoff() { dc exec -T controller /usr/local/bin/fp-deployment-controller inspect-handoff "$@"; }
reconcile() { dc exec -T controller /usr/local/bin/fp-deployment-controller reconcile-connected compose "$@" 2>&1; }
dc up -d --wait --no-deps controller
org=interop
office_configure policy "$org" "$actor" - office-team
operator authorization authorization install-policy qualification "$org" 0 "/bootstrap/policy-$org.json" >/dev/null
admit_registry_keys "$org"
generation=0
for app in "${office_apps[@]}" files mail; do
    generation=$(operator registry registry catalog approve "$org" "${candidate[$app]}" "$FP_QUAL_ARCH" "$generation" "/bootstrap/$app-approval.json" | jq -er .generation)
done
declare -A fence host principal scope
for app in files mail; do
    scope[$app]=$(dc exec -T controller /usr/local/bin/fp-deployment-controller application-scope "$org" "org.fuzzypeanut.$app" | tr -d '\r')
done
# One controller approval policy for both applications' operator inputs.
docker run --rm --network none -v "$FP_SECRETS_DIR:/owner" "$python_image" python -c '
import json, os, sys
from pathlib import Path
mailnet, storagenet, externalnet, org = sys.argv[1:]
path = Path("/owner/controller/application-inputs.json")
path.write_text(json.dumps({"egressProfiles": {"mail-destinations": {"composeNetwork": mailnet}, "files-object-storage": {"composeNetwork": storagenet},
                                              "files-external-storage": {"composeNetwork": externalnet}},
    "approvals": [dict(organization=org, plugin="org.fuzzypeanut.mail", secretRefs=["mail-credential-key"], egressProfiles=["mail-destinations"]),
                  dict(organization=org, plugin="org.fuzzypeanut.files", secretRefs=["files-storage-credential", "files-external-storage-credential"],
                       egressProfiles=["files-object-storage", "files-external-storage"])]}))
os.chown(path, -1, 999); path.chmod(0o640)' "$mailnet" "$storagenet" "$externalnet" "$org"
mail_configure inputs "${scope[mail]}" "$(id -u)"
files_configure inputs "${scope[files]}" "$(id -u)"
# Each signed editor must fail before Files is available, without leaving an intent.
for app in "${office_apps[@]}"; do
    if operator registry registry catalog intent "$org" "${candidate[$app]}" "$FP_QUAL_ARCH" "$generation" "$app-without-files" \
        >"$state/$app-refusal.log" 2>&1 || ! grep -Fxq DEPENDENCY_MISSING "$state/$app-refusal.log"; then
        echo "Expected DEPENDENCY_MISSING from $app before Files" >&2
        exit 1
    fi
    if operator registry registry catalog inspect-intent "$org" "$app-without-files" \
        >"$state/$app-intent.log" 2>&1 || ! grep -Fxq OPERATION_UNKNOWN "$state/$app-intent.log"; then
        echo "$app left an intent after Registry refused its missing dependency" >&2
        exit 1
    fi
done
pass "Registry refused each signed editor before Files was active"

# Files has no reverse dependency on its contributors. Mail discovers all four resource providers.
editors='[]'
for app in mail files "${office_apps[@]}"; do
    operator registry registry catalog intent "$org" "${candidate[$app]}" "$FP_QUAL_ARCH" "$generation" "$app-interop" >"$state/intent-$app.json"
    fence[$app]=$(operator registry registry catalog prepare-execution "$org" "$app-interop" /packages | jq -er .fence)
    handoff compose "$org" "$app-interop" "${fence[$app]}" >"$state/handoff-$app.json"
    principal[$app]=$(jq -er .workloadIdentities.api "$state/handoff-$app.json")
    # The Gateway forwards only to the workload image the Registry approved (handoff 1.11): for an image signed by
    # its index, that is the platform manifest the route destination publishes, not the signed index reference.
    approved=$(jq -er .workloads.api "$state/handoff-$app.json")
    owner=$(printf '%s' "$org/$app-interop/${fence[$app]}" | sha256sum | cut -c1-32)
    host[$app]="fp-$(printf '%s' "$owner/api" | sha256sum | cut -c1-32)"
    case $app in
        mail|files) "${app}_configure" workload "${principal[$app]}" "${host[$app]}" "${candidate[$app]}" "$approved" ;;
        *) office_configure workload "$app" "${principal[$app]}" "${host[$app]}" "${candidate[$app]}" "$approved" "$org"
           operator audit audit workload-key admit qualification "${principal[$app]}" "/bootstrap/${principal[$app]}.audit.pub" >/dev/null ;;
    esac
    operator identity identity workload-key admit qualification "${principal[$app]}" "/bootstrap/${principal[$app]}.pub" >/dev/null
    dc restart identity authorization app >/dev/null
    reconcile "$org" "$app-interop" "${fence[$app]}" | tail -1
    for attempt in $(seq 1 30); do
        if dc exec -T activator /usr/local/bin/fp-deployment-controller activate-connected compose "$org" "$app-interop" "${fence[$app]}" >/dev/null 2>&1; then break; fi
        [[ "$attempt" == 30 ]] && { docker logs --tail 40 "${host[$app]}"; exit 1; }
        sleep 1
    done
    # Registry advertises Files as a resource provider without an editor.
    # Every subsequent activation adds only that editor's contribution.
    if [[ "$app" != mail ]]; then
        if [[ "$app" != files ]]; then
            editors=$(jq -c --arg action "org.fuzzypeanut.$app/open-editor" '. + [$action] | sort' <<<"$editors")
        fi
        snapshot="$evidence/after-$app.json"
        operator registry registry catalog optional-capabilities "$org" >"$snapshot"
        jq -e --argjson expected "$editors" '
            (.bindings | any(.consumer=="org.fuzzypeanut.mail" and .capability=="org.fuzzypeanut.files.resources")) and
            (.bindings | all(.consumer!="org.fuzzypeanut.files")) and
            ([.actions[] | select(.point=="org.fuzzypeanut.files.office-editors" and .status=="served") |
                .action] | sort) == $expected' "$snapshot" >/dev/null ||
            { echo "Unexpected editor availability after activating $app" >&2; exit 1; }
    fi
done
jq -e '.workloadSecrets == {"api":["mail-credential-key"]} and .workloadEgress == {"api":["mail-destinations"]}' "$state/intent-mail.json" >/dev/null
jq -e '(.workloadSecrets.api | sort) == ["files-external-storage-credential","files-storage-credential"]
    and (.workloadEgress.api | sort) == ["files-external-storage","files-object-storage"]' "$state/intent-files.json" >/dev/null
jq -e '.bindings == {}' "$state/intent-files.json" "$state/intent-mail.json" >/dev/null
operator registry registry catalog optional-capabilities "$org" >"$evidence/bindings.json"
jq -e '.bindings | all(.consumer!="org.fuzzypeanut.files")' "$evidence/bindings.json" >/dev/null
for app in "${office_apps[@]}"; do
    jq -e --arg action "org.fuzzypeanut.$app/open-editor" '
        .actions | any(.point=="org.fuzzypeanut.files.office-editors" and .action==$action and .status=="served")
    ' "$evidence/bindings.json" >/dev/null
done
for capability in files documents spreadsheets presentations; do
    jq -e --arg c "org.fuzzypeanut.$capability.resources" '.bindings | any(.consumer=="org.fuzzypeanut.mail" and .capability==$c)' "$evidence/bindings.json" >/dev/null
done
pass "Files received all three editor contributions without reverse bindings and Mail gained all four optional capabilities"

step "Enable the recipient directory for Files and the Office providers"
office_configure directory "$org" office-team \
    "${principal[files]}=org.fuzzypeanut.files:workspace:org.fuzzypeanut.files.workspace:node" \
    "${principal[documents]}=org.fuzzypeanut.documents:personal:org.fuzzypeanut.documents.personal:document" \
    "${principal[spreadsheets]}=org.fuzzypeanut.spreadsheets:personal:org.fuzzypeanut.spreadsheets.personal:workbook" \
    "${principal[presentations]}=org.fuzzypeanut.presentations:personal:org.fuzzypeanut.presentations.personal:deck"
# PRD 0098: before background work Mail asks which members may still use it. The controller admits its key for that in a
# real installation; here the operator pins it, for this question alone and without the recipient directory.
docker run --rm --network none -v "$FP_SECRETS_DIR:/owner" "$python_image" python -B -c '
import json, os, sys
from pathlib import Path
principal, organization = sys.argv[1:]
root = Path("/owner")
def write(path, text):
    path.write_text(text)
    os.chown(path, -1, 999)
    path.chmod(0o640)
write(root / f"authorization/{principal}.pub", (root / f"operator/{principal}.pub").read_text())
path = root / "authorization/trust.json"
trust = json.loads(path.read_text())
assert principal not in trust
trust[principal] = {"public_key_file": f"/run/fp/{principal}.pub", "scopes": ["authorization:application-access"]}
write(path, json.dumps(trust))
path = root / "authorization/sharing-admission.json"
mail = "org.fuzzypeanut.mail"
route = dict(organizationId=organization, owner=mail, type="platform.route", id="mailbox", capabilityVersion="1.0.0")
write(path, json.dumps(json.loads(path.read_text()) + [dict(issuer=principal, route=route, action=mail + ".mailbox", resourceType="mailbox")]))
' "${principal[mail]}" "$org"
for app in mail files "${office_apps[@]}"; do
    operator authorization authorization workload-key admit qualification "${principal[$app]}" "/bootstrap/${principal[$app]}.pub" >/dev/null
done
dc restart identity authorization >/dev/null
pass "Authorization's recipient broker admits exactly the Files and Office workloads for their own resource types and the office-team group, and Mail may only ask who may still use it"

step "Seed synthetic mail"
smtp() {
    docker run --rm --network "${project}_mailnet" -v "$FP_SECRETS_DIR/development-ca.crt:/ca.crt:ro" -v "$here:/signed:ro" \
        "$python_image" python -B /signed/mailbox.py "$@"
}
smtp seed-attachment >"$state/seeded-attachment.json"
pass "seeded a message with a 3 MB attachment over SMTPS"

step "Chromium through the signed Shell"
cp "$FP_SECRETS_DIR/credentials/enrollment-invitation" "$state/enrollment-invitation"
# Keep Chromium off the host network while the controller adds and removes links.
source tools/installer/tests/browser.sh
browser() {
    browser_app_port=48443 browser_admin_port=48444 browser_run \
        -e MAIL_APP_ORIGIN=https://fp-app.localhost:48443 -e MAIL_ADMIN_ORIGIN=https://fp-admin.localhost:48444 \
        -e MAIL_ORGANIZATION="$org" -v "$state:/state" -v "$evidence:/evidence" \
        -v "$here/$1:/fixture-test/test.mjs:ro" -- /fixture-test/test.mjs "$2" |
        tee -a "$evidence/qualification.txt"
}
# A host network change during the first navigation can interrupt Chromium after
# Compose restarts. Only retry the initial admin GET, before invitation redemption.
if ! browser browser.mjs enroll 2>"$state/enroll.err"; then
    cat "$state/enroll.err" >&2
    grep -Fxq 'page.goto: net::ERR_NETWORK_CHANGED at https://fp-admin.localhost:48444/' "$state/enroll.err" || exit 1
    [[ ! -e "$state/session-48443.json" ]] || exit 1
    echo 'Initial admin navigation interrupted by a network change. Retrying once.' >&2
    browser browser.mjs enroll
fi
browser files-interop.mjs interop | tee "$state/interop.out"
sent=$(grep -o '"sentSha256":"[0-9a-f]*"' "$state/interop.out" | cut -d'"' -f4)
smtp attachment "Signed Files attachment" interop.bin "$sent"
pass "the recipient's mailbox received interop.bin with the SHA-256 of the original stored in Files"

step "Second member and live policy changes"
browser office-interop.mjs members
member=$(jq -er .actor "$state/member.json")
office_configure policy "$org" "$actor" "$member" office-team
office_configure policy "$org" "$actor" "$member" office-team withdrawn
office_configure elsewhere elsewhere "$actor"
operator authorization authorization install-policy qualification "$org" 1 "/bootstrap/policy-$org.json" >/dev/null
operator authorization authorization install-policy qualification elsewhere 0 /bootstrap/policy-elsewhere.json >/dev/null
pass "a second synthetic member was created and enrolled through the administrative Shell and admitted to $org in the office-team group"
# The browser asks for the group withdrawal while a transfer is paused between chunks.
(
    for _ in $(seq 1 1800); do
        if [[ -f "$state/withdraw-group-ready" ]]; then
            operator authorization authorization install-policy qualification "$org" 2 "/bootstrap/policy-$org-withdrawn.json" >/dev/null
            touch "$state/withdraw-group-done"
            exit 0
        fi
        sleep 0.5
    done
) &
watcher=$!

step "Office copies through the signed Shell"
browser office-interop.mjs office | tee "$state/office.out"
wait "$watcher" || true
jq -r 'to_entries[] | "\(.key)\t\(.value)"' "$state/office-sent.json" | while IFS=$'\t' read -r name digest; do
    smtp attachment "Signed Office copies" "$name" "$digest"
done
pass "the recipient's mailbox received every Office copy and the Files file with the SHA-256 each provider and Files published"
echo 'PASS signed Mail, Files and Office interoperability qualification'
