#!/usr/bin/env bash
# Sourced by owner-dev.sh after confirming the persistent installation and operator boundary.
# Both first install and refresh build the native module from the same
# standalone pin as the packager. Keep the explicit backend upgrade input.
build_contacts() {
    contacts_image=${1:-fuzzypeanut-contacts:owner-dev-$package_revision}
    contacts_web_image="fuzzypeanut-contacts-web:owner-dev-$package_revision"
    if [[ -z ${1:-} ]]; then
        build_image "$contacts_image" "$package_source/Dockerfile" "$package_source"
    fi
    docker build -f "$package_source/Web.Dockerfile" -t "$contacts_web_image" "$package_source"
}

install_contacts() {
    local org=owner-contacts request=owner-contacts-first actor image reference candidate generation
    local postgres_image=postgres@sha256:6ffe8a1f493d046f17c6ba72238347d9b9c63bf90d1dd385ecee394942eaf8bc
    local contacts_image contacts_web_image
    [[ -f "$FP_SECRETS_DIR/bootstrap-complete" && -f "$FP_SECRETS_DIR/calendar-complete" ]]
    [[ -f "$FP_SECRETS_DIR/app/client.pem" && ! -f "$FP_SECRETS_DIR/contacts-complete" ]]
    build_contacts
    actor=$(jq -er '.members | keys | if length == 1 then .[0] else error("one bootstrap owner required") end' "$FP_SECRETS_DIR/operator/policy.json")
    reference=$(docker image inspect "$contacts_image" --format '{{index .RepoDigests 0}}')
    [[ "$reference" == *@sha256:* ]]
    image="docker.io/$reference"
    candidate=$(stage_contacts "$contacts_image" "$contacts_web_image" "$image" "$package_version")

    configure_contacts database
    docker run --rm --network "$network" --user 999:999 -v "$FP_SECRETS_DIR/operator:/bootstrap:ro" \
        -v "$PWD/components/deploy/helm/fuzzypeanut/provision-db.sh:/provision.sh:ro" \
        --entrypoint sh "$postgres_image" -ec '
        export PGHOST=postgres PGSSLMODE=verify-full PGSSLROOTCERT=/bootstrap/ca.crt
        export PGUSER=postgres PGPASSWORD="$(cat /bootstrap/admin-password)"
        sh /provision.sh contacts /bootstrap/contacts-migration-password /bootstrap/contacts-runtime-password >/dev/null
    '
    docker run --rm --network "$network" --read-only --cap-drop ALL --security-opt no-new-privileges \
        -v "$FP_SECRETS_DIR/operator/contacts-url:/bootstrap/url:ro" \
        -v "$FP_SECRETS_DIR/operator/ca.crt:/bootstrap/ca.crt:ro" \
        -e FP_DATABASE_URL_FILE=/bootstrap/url "$contacts_image" migrate

    configure_contacts policy "$actor"
    operator authorization authorization install-policy owner-contacts "$org" 0 /bootstrap/contacts-policy.json
    for key in owner-app owner-admin; do
        operator registry registry catalog controller-key admit-gateway "$key" "$org" default "/bootstrap/$key.pub"
    done
    operator registry registry catalog controller-key admit owner-controller "$org" default /bootstrap/owner-controller.pub
    operator registry registry catalog controller-key admit-activator owner-activator "$org" default /bootstrap/owner-activator.pub

    generation=$(operator registry registry catalog approve "$org" "$candidate" amd64 0 /bootstrap/contacts-approval.json | jq -er .generation)
    activate_contacts "$org" "$request" "$candidate" "$generation" "$image"
}

stage_contacts() {
    local contacts_image=$1 web_image=$2 image=$3 version=$4 artifact container
    local postgres_image=postgres@sha256:6ffe8a1f493d046f17c6ba72238347d9b9c63bf90d1dd385ecee394942eaf8bc
    artifact=$(mktemp -d)
    container=$(docker create --network none "$web_image" /unused)
    docker cp "$container:/dist/main.js" "$artifact/main.js"
    docker rm "$container" >/dev/null
    docker save "$contacts_image" | docker run --rm -i --network none --user "$(id -u):$(id -g)" \
        -v "$FP_SECRETS_DIR/packages:/packages" --entrypoint tar "$postgres_image" \
        --skip-old-files -xf - -C /packages --strip-components=2 --no-same-owner blobs/sha256
    docker run --rm --network none -v "$FP_SECRETS_DIR:/owner" -v "$artifact:/artifacts:ro" \
        -v "$package_source:/contacts:ro" "$python_image" python /contacts/package.py \
        /owner "$image" /artifacts/main.js /owner/operator/calendar-trust.json "$version"
    rm "$artifact/main.js"
    rmdir "$artifact"
    operator registry registry catalog stage /bootstrap/contacts-manifest.json /packages amd64 | jq -er .candidate

}

activate_contacts() {
    local org=$1 request=$2 candidate=$3 generation=$4 image=$5 fence principal owner host attempt
    operator registry registry catalog intent "$org" "$candidate" amd64 "$generation" "$request" >/dev/null
    fence=$(operator registry registry catalog prepare-execution "$org" "$request" /packages | jq -er .fence)
    principal=$(dc exec -T controller /usr/local/bin/fp-deployment-controller inspect-handoff compose "$org" "$request" "$fence" | jq -er .workloadIdentities.api)
    owner=$(printf '%s' "$org/$request/$fence" | sha256sum | cut -c1-32)
    host="fp-$(printf '%s' "$owner/api" | sha256sum | cut -c1-32)"
    configure_contacts workload "$principal" "$host" "$candidate" "$image"
    operator identity identity workload-key admit owner-contacts "$principal" "/bootstrap/$principal.pub"
    dc up -d --wait --no-deps postgres identity authorization app controller activator
    dc restart identity authorization app
    dc exec -T controller /usr/local/bin/fp-deployment-controller reconcile-connected compose "$org" "$request" "$fence"
    for attempt in $(seq 1 15); do
        if dc exec -T activator /usr/local/bin/fp-deployment-controller activate-connected compose "$org" "$request" "$fence"; then
            printf '%s\n%s\n%s\n' "$fence" "$host" "$request" >"$FP_SECRETS_DIR/contacts-workload"
            touch "$FP_SECRETS_DIR/contacts-complete"
            return
        fi
        sleep 1
    done
    return 1
}

refresh_contacts() {
    local version=$1 org=owner-contacts plugin=org.fuzzypeanut.contacts candidate generation old_request image reference
    local contacts_image contacts_web_image
    [[ "$version" =~ ^1\.0\.0-dev\.[0-9]+$ ]]
    [[ -f "$FP_SECRETS_DIR/contacts-complete" ]]
    local -a installed
    mapfile -t installed <"$FP_SECRETS_DIR/contacts-workload"
    old_request=${installed[2]:-owner-contacts-first}
    build_contacts "${FP_CONTACTS_NEXT_IMAGE:-}"
    reference=$(docker image inspect "$contacts_image" --format '{{index .RepoDigests 0}}')
    image="docker.io/$reference"
    local prior
    prior=$(operator registry registry catalog inspect-execution "$org" "$old_request" "${installed[0]}")
    local previous_image
    previous_image=$(jq -er .workloads.api <<<"$prior")
    [[ "$previous_image" == "$image" || "${FP_CONTACTS_EXPAND:-}" == 1 ]]
    generation=$(jq -er .generation <<<"$prior")
    candidate=$(stage_contacts "$contacts_image" "$contacts_web_image" "$image" "$version")

    mkdir -p "$FP_SECRETS_DIR/backups"
    local backup="$FP_SECRETS_DIR/backups/contacts-before-$version.sql"
    if [[ ! -e "$backup" ]]; then
        dc exec -T postgres sh -ec 'export PGPASSWORD="$(cat /run/fp/admin-password)"; exec pg_dump -U postgres fp_contacts' >"$backup.partial"
        mv "$backup.partial" "$backup"
    fi
    generation=$(operator registry registry catalog revoke-approval "$org" "$plugin" "$generation" | jq -er .generation)
    local retirement="contacts-retire-$version"
    operator registry registry catalog uninstall-retain "$org" "$plugin" "$retirement" compose "$generation" --replacing
    local outcome
    if outcome=$(dc exec -T controller /usr/local/bin/fp-deployment-controller reconcile-connected compose "$org" "$old_request" "${installed[0]}" 2>&1); then
        echo 'Expected the withdrawn Contacts fence to deny reconciliation.' >&2
        return 1
    fi
    [[ "$outcome" == HANDOFF_DENIED ]]
    operator registry registry catalog uninstall-retain "$org" "$plugin" "$retirement" compose "$generation" --replacing |
        jq -e '.state=="uninstalled" and .data=="retained"' >/dev/null
    if [[ "$previous_image" != "$image" ]]; then
        docker run --rm --network "$network" --read-only --cap-drop ALL --security-opt no-new-privileges \
            -v "$FP_SECRETS_DIR/operator/contacts-url:/bootstrap/url:ro" \
            -v "$FP_SECRETS_DIR/operator/ca.crt:/bootstrap/ca.crt:ro" \
            -e FP_DATABASE_URL_FILE=/bootstrap/url "$contacts_image" migrate
    fi
    generation=$(operator registry registry catalog approve "$org" "$candidate" amd64 "$generation" /bootstrap/contacts-approval.json | jq -er .generation)
    activate_contacts "$org" "contacts-$version" "$candidate" "$generation" "$image"
}

configure_contacts() {
    docker run --rm --network none -v "$FP_SECRETS_DIR:/owner" \
        -v "$PWD/components/deploy/owner-dev-contacts.py:/configure.py:ro" \
        "$python_image" python /configure.py "$@"
}
