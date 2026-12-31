#!/usr/bin/env bash
# Sourced by owner-dev.sh. Native Files in the unified owner-contacts workspace with the private VersityGW
# development storage provider. Adding an application changes the Registry generation, so every unified workload
# is retired with its data retained and reactivated at one final generation with fresh exact-fence credentials
# (owner-dev.md, "Before replacing a signed workload").
files_org=owner-contacts
files_plugin=org.fuzzypeanut.files
files_image=${FP_FILES_IMAGE:-fuzzypeanut-files:owner-dev}
files_web_image=${FP_FILES_WEB_IMAGE:-fuzzypeanut-files-web:owner-dev}
storage_project=${project}-storage
files_postgres_image=postgres@sha256:6ffe8a1f493d046f17c6ba72238347d9b9c63bf90d1dd385ecee394942eaf8bc
# Existing unified applications: plugin, lifecycle marker. Providers precede consumers.
unified_apps=(
    "org.fuzzypeanut.contacts contacts-workload"
    "org.fuzzypeanut.mail unified-mail-workload"
    "org.fuzzypeanut.calendar unified-calendar-workload"
    "org.fuzzypeanut.documents unified-documents-workload"
    "org.fuzzypeanut.spreadsheets unified-spreadsheets-workload"
    "org.fuzzypeanut.presentations unified-presentations-workload"
)

configure_files() {
    docker run --rm --network none -v "$FP_SECRETS_DIR:/owner" \
        -v "$PWD/components/deploy/owner-dev-files.py:/configure.py:ro" "$python_image" python -B /configure.py "$@"
}
storage_compose() { docker compose -p "$storage_project" -f components/deploy/owner-dev-storage.compose.yaml "$@"; }
registry() { operator registry registry catalog "$@"; }
generation() {
    dc exec -T postgres sh -ec 'PGPASSWORD="$(cat /run/fp/admin-password)" psql -X -Atq -U postgres -d fp_registry \
        -c "SELECT generation FROM registry_organization WHERE organization='"'$files_org'"'"' | tr -d '\r'
}

# Start the private provider, initialize its bucket once and approve its network as Files' egress profile.
files_storage() {
    configure_files storage "$(id -u)"
    storage_compose create >/dev/null 2>&1
    docker run --rm --network none -v "${storage_project}_data:/data" --entrypoint sh "$files_postgres_image" -ec \
        'mkdir -p /data/fuzzypeanut-files && chown 999:999 /data /data/fuzzypeanut-files && chmod 0700 /data'
    storage_compose up -d >/dev/null
    # Files' external storage profile (PRD 0048 increment 2): an internal network with no member, so none approved.
    docker network inspect "${storage_project}_external" >/dev/null 2>&1 ||
        docker network create --internal "${storage_project}_external" >/dev/null
    configure_files approvals "$(docker network inspect "${storage_project}_storage" --format '{{.Id}}')" \
        "$(docker network inspect "${storage_project}_external" --format '{{.Id}}')"
}

# Activate one fence, retrying while the workload starts.
files_activate() {
    local request=$1 fence=$2 attempt
    for attempt in $(seq 1 60); do
        if dc exec -T activator /usr/local/bin/fp-deployment-controller activate-connected compose "$files_org" "$request" "$fence" >/dev/null 2>&1; then
            return 0
        fi
        sleep 2
    done
    echo "Activation of $request did not complete." >&2
    return 1
}

install_files() {
    local version=${1:-1.0.0-dev.2} stamp=${2:-$(date +%s)}
    local state="$FP_SECRETS_DIR/backups/files-integration-$stamp" image artifact container candidate entry plugin marker
    local fence host request principal old image_ref old_candidate generation scope revision index
    local -a workload
    [[ -f "$FP_SECRETS_DIR/bootstrap-complete" && ! -f "$FP_SECRETS_DIR/files-complete" ]]
    mkdir -p "$state"

    # 1. Coordinated backup: every database and the private runtime configuration.
    dc exec -T postgres sh -ec 'export PGPASSWORD="$(cat /run/fp/admin-password)"; exec pg_dumpall -U postgres' | gzip >"$state/postgres.sql.gz"
    docker run --rm --network none -v "$FP_SECRETS_DIR:/owner:ro" -v "$state:/backup" "$python_image" sh -ec \
        'umask 077 && cd /owner && tar czf /backup/runtime-config.tar.gz --exclude=./backups --exclude=./packages . && chown '"$(id -u)"' /backup/runtime-config.tar.gz'

    # 2. Record each unified application's current fence, principal, candidate and image before retiring it.
    : >"$state/applications"
    for entry in "${unified_apps[@]}"; do
        read -r plugin marker <<<"$entry"
        mapfile -t workload <"$FP_SECRETS_DIR/$marker"
        old=$(docker inspect "${workload[1]}" --format '{{range .Mounts}}{{if eq .Destination "/run/fp/workload/application.json"}}{{.Source}}{{end}}{{end}}' | xargs dirname | xargs basename)
        [[ "$old" == fp.workload.* ]]
        image_ref=$(jq -er --arg p "$old" '.workloads[$p].image' "$FP_SECRETS_DIR/app/gateway.json")
        old_candidate=$(jq -er --arg p "$old" '.workloads[$p].candidate' "$FP_SECRETS_DIR/app/gateway.json")
        printf '%s %s %s %s %s %s %s\n' "$plugin" "$marker" "${workload[0]}" "${workload[2]}" "$old" "$old_candidate" "$image_ref" >>"$state/applications"
    done

    # 3. Package and stage the signed Files release from the qualified images.
    image="docker.io/$(docker image inspect "$files_image" --format '{{index .RepoDigests 0}}')"
    [[ "$image" == *@sha256:* ]]
    artifact=$(mktemp -d)
    container=$(docker create --network none "$files_web_image" /unused)
    docker cp "$container:/dist/main.js" "$artifact/main.js" >/dev/null
    docker rm "$container" >/dev/null
    docker save "$files_image" | docker run --rm -i --network none --user "$(id -u):$(id -g)" \
        -v "$FP_SECRETS_DIR/packages:/packages" --entrypoint tar "$files_postgres_image" \
        --skip-old-files -xf - -C /packages --strip-components=2 --no-same-owner blobs/sha256
    docker run --rm --network none -v "$FP_SECRETS_DIR:/owner" -v "$artifact:/artifacts:ro" -v "$package_source:/files:ro" \
        -e FP_PUBLISHER_KEY=/owner/ca/calendar-publisher.key "$python_image" sh -ec '
        python -B /files/package.py /owner "$1" /artifacts/main.js /owner/operator/calendar-trust.json "$3"
        chown "$2:999" /owner/operator/files-manifest.json /owner/operator/files-approval.json
        chmod 0640 /owner/operator/files-manifest.json /owner/operator/files-approval.json' sh "$image" "$(id -u)" "$version"
    rm "$artifact/main.js"
    rmdir "$artifact"
    candidate=$(registry stage /bootstrap/files-manifest.json /packages amd64 | jq -er .candidate)
    printf '%s %s\n' "$candidate" "$image" >"$state/files-candidate"

    # 4. Files database, private storage and operator inputs.
    configure_files database
    docker run --rm --network "$network" --user 999:999 -v "$FP_SECRETS_DIR/operator:/bootstrap:ro" \
        -v "$FP_OWNER_DEV_POSTGRES_CONFIG_DIR/provision-db.sh:/provision.sh:ro" --entrypoint sh "$files_postgres_image" -ec '
        export PGHOST=postgres PGSSLMODE=verify-full PGSSLROOTCERT=/bootstrap/ca.crt
        export PGUSER=postgres PGPASSWORD="$(cat /bootstrap/admin-password)"
        sh /provision.sh files /bootstrap/files-migration-password /bootstrap/files-runtime-password >/dev/null'
    docker run --rm --network "$network" --read-only --cap-drop ALL --security-opt no-new-privileges \
        -v "$FP_SECRETS_DIR/operator/files-url:/bootstrap/url:ro" -v "$FP_SECRETS_DIR/operator/ca.crt:/bootstrap/ca.crt:ro" \
        -e FP_DATABASE_URL_FILE=/bootstrap/url "$files_image" migrate
    files_storage
    dc up -d --wait --no-deps controller
    scope=$(dc exec -T controller /usr/local/bin/fp-deployment-controller application-scope "$files_org" "$files_plugin" | tr -d '\r')
    configure_files inputs "$scope" "$(id -u)"

    # 5. Authorization: the Files route for the workspace owner(s), the files-review group, and its admission.
    dc exec -T postgres sh -ec 'PGPASSWORD="$(cat /run/fp/admin-password)" psql -X -Atq -U postgres -d fp_authorization \
        -c "SELECT revision || chr(9) || snapshot::text FROM organization_policy WHERE organization_id='"'$files_org'"' ORDER BY revision DESC LIMIT 1"' \
        | tr -d '\r' >"$state/policy.tsv"
    revision=$(cut -f1 "$state/policy.tsv")
    cut -f2- "$state/policy.tsv" >"$FP_SECRETS_DIR/operator/files-policy-snapshot.json"
    configure_files policy /owner/operator/files-policy-snapshot.json
    operator authorization authorization install-policy files-integration "$files_org" "$revision" /bootstrap/files-policy.json >/dev/null

    # 6. Retire the existing workloads with their data retained (consumers before providers).
    generation=$(generation)
    for (( index=${#unified_apps[@]}-1; index>=0; index-- )); do
        read -r plugin marker fence request old old_candidate image_ref < <(sed -n "$((index+1))p" "$state/applications")
        generation=$(registry revoke-approval "$files_org" "$plugin" "$generation" | jq -er .generation)
        registry uninstall-retain "$files_org" "$plugin" "$request" compose "$generation" --replacing >/dev/null
        # The withdrawn handoff makes the controller remove the old runtime and record its cleanup.
        dc exec -T controller /usr/local/bin/fp-deployment-controller reconcile-connected compose "$files_org" "$request" "$fence" >/dev/null 2>&1 || true
    done
    activate_unified "$stamp"
}

# Complete the retained uninstalls, approve the complete set and install it at the final generation.
activate_unified() {
    local stamp=$1 state="$FP_SECRETS_DIR/backups/files-integration-$1" plugin marker fence request old old_candidate image_ref
    local candidate image generation pending phase entry principal host retired
    local -a workload
    read -r candidate image <"$state/files-candidate"
    generation=$(generation)
    # Re-issuing the identical request records completion once the controller has reported cleanup.
    while read -r plugin marker fence request old old_candidate image_ref <&3; do
        retired=$(dc exec -T postgres sh -ec 'PGPASSWORD="$(cat /run/fp/admin-password)" psql -X -Atq -U postgres -d fp_registry \
            -c "SELECT generation FROM registry_uninstall WHERE organization='"'$files_org'"' AND request_id='"'$request'"'"' | tr -d '\r')
        if [[ -n "$retired" ]]; then registry uninstall-retain "$files_org" "$plugin" "$request" compose "$retired" --replacing >/dev/null; fi
    done 3<"$state/applications"

    # Every retirement must have completed its runtime cleanup before the set is approved again.
    pending=$(dc exec -T postgres sh -ec 'PGPASSWORD="$(cat /run/fp/admin-password)" psql -X -Atq -U postgres -d fp_registry \
        -c "SELECT count(*) FROM registry_uninstall WHERE organization='"'$files_org'"' AND completed_at IS NULL"' | tr -d '\r')
    [[ "$pending" == 0 ]] || { echo "Retained uninstall cleanup is incomplete ($pending)." >&2; return 1; }

    # 7. Approve the complete application set, then install at the final generation.
    if [[ -f "$state/generation" ]]; then generation=$(cat "$state/generation"); else
    while read -r plugin marker fence request old old_candidate image_ref <&3; do
        docker run --rm --network none -v "$FP_SECRETS_DIR:/owner" "$python_image" python -c '
import json, os, sys
plugin, uid = sys.argv[1:]
path = f"/owner/operator/approval-{plugin}.json"
open(path, "w").write(json.dumps({"grants": [plugin + (".mailbox" if plugin.endswith(".mail") else ".personal")], "frontend": True}))
os.chown(path, int(uid), 999); os.chmod(path, 0o640)' "$plugin" "$(id -u)"
        generation=$(registry approve "$files_org" "$old_candidate" amd64 "$generation" "/bootstrap/approval-$plugin.json" | jq -er .generation)
    done 3<"$state/applications"
    generation=$(registry approve "$files_org" "$candidate" amd64 "$generation" /bootstrap/files-approval.json | jq -er .generation)
    echo "$generation" >"$state/generation"
    fi

    # Providers activate before consumers so optional capability bindings resolve: Contacts, then Mail, then the rest.
    for phase in contacts mail rest; do
        local -a planned=()
        while read -r plugin marker fence request old old_candidate image_ref; do
            case "$phase:$plugin" in
                contacts:org.fuzzypeanut.contacts | mail:org.fuzzypeanut.mail) ;;
                rest:org.fuzzypeanut.contacts | rest:org.fuzzypeanut.mail | contacts:* | mail:*) continue ;;
            esac
            planned+=("$plugin $marker $old $old_candidate $image_ref")
        done <"$state/applications"
        [[ "$phase" == rest ]] && planned+=("$files_plugin unified-files-workload - $candidate $image")
        for entry in "${planned[@]}"; do
            read -r plugin marker old old_candidate image_ref <<<"$entry"
            request="unified-${plugin#org.fuzzypeanut.}-refresh-$stamp"
            registry intent "$files_org" "$old_candidate" amd64 "$generation" "$request" >/dev/null
            fence=$(registry prepare-execution "$files_org" "$request" /packages | jq -er .fence)
            principal=$(dc exec -T controller /usr/local/bin/fp-deployment-controller inspect-handoff compose "$files_org" "$request" "$fence" | jq -er .workloadIdentities.api)
            host="fp-$(printf '%s' "$(printf '%s' "$files_org/$request/$fence" | sha256sum | cut -c1-32)/api" | sha256sum | cut -c1-32)"
            if [[ "$plugin" == "$files_plugin" ]]; then
                configure_files workload "$principal" "$host" "$old_candidate" "$image_ref"
            else
                configure_files reissue "$old" "$principal" "$host" "$old_candidate" "$image_ref"
            fi
            operator identity identity workload-key admit files-integration "$principal" "/bootstrap/$principal.pub" >/dev/null
            printf '%s\n%s\n%s\n' "$fence" "$host" "$request" >"$FP_SECRETS_DIR/$marker"
        done
        dc restart identity authorization app >/dev/null
        for entry in "${planned[@]}"; do
            read -r plugin marker _ <<<"$entry"
            mapfile -t workload <"$FP_SECRETS_DIR/$marker"
            if [[ "$marker" == contacts-workload ]]; then
                dc exec -T controller /usr/local/bin/fp-deployment-controller reconcile-connected compose "$files_org" "${workload[2]}" "${workload[0]}"
            else
                native_application start "$files_org" "$marker" "${workload[2]%-refresh-*}"
            fi
            files_activate "${workload[2]}" "${workload[0]}"
        done
    done
    touch "$FP_SECRETS_DIR/files-complete"
    echo "Files installed in $files_org at Registry generation $generation as $candidate."
}

# Operator quota administration for one member (bytes or "default").
files_quota() {
    docker run --rm --network "$network" -v "$FP_SECRETS_DIR/operator/files-url:/bootstrap/url:ro" \
        -v "$FP_SECRETS_DIR/operator/ca.crt:/bootstrap/ca.crt:ro" -e FP_DATABASE_URL_FILE=/bootstrap/url "$files_image" quota "$@"
}
