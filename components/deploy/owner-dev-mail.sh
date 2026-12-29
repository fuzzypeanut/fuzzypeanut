#!/usr/bin/env bash
# Sourced by owner-dev.sh. Installs the signed native Mail in its own owner-mail organization with an
# operator-delivered credential key and an egress profile that reaches only the disposable test mail
# service. Never configure the owner's real mail accounts here.
mail_org=owner-mail
mail_plugin=org.fuzzypeanut.mail
mail_image=${FP_MAIL_IMAGE:-fuzzypeanut-mail:owner-dev}
mail_web_image=${FP_MAIL_WEB_IMAGE:-fuzzypeanut-mail-web:owner-dev}
mailtest_project=${project}-mailtest

configure_mail() {
    docker run --rm --network none -v "$FP_SECRETS_DIR:/owner" \
        -v "$PWD/components/deploy/owner-dev-mail.py:/configure.py:ro" "$python_image" python -B /configure.py "$@"
}

mail_test_compose() {
    local FP_MAILTEST_USERS
    FP_MAILTEST_USERS=$(jq -er 'to_entries | map("\(.key):\(.value)@example.test") | join(",")' "$FP_SECRETS_DIR/mailtest/accounts.json")
    FP_MAILTEST_USERS=$FP_MAILTEST_USERS docker compose -p "$mailtest_project" \
        -f components/deploy/owner-dev-mailtest.compose.yaml "$@"
}

# Start the synthetic mail service and refresh the approved private network.
mail_test() {
    configure_mail mailtest "$(id -u)"
    mail_test_compose up -d >/dev/null
    configure_mail approvals "$(docker network inspect "${mailtest_project}_mail" --format '{{.Id}}')"
}

mail_seed() {
    local password
    password=$(jq -er .alice "$FP_SECRETS_DIR/mailtest/accounts.json")
    docker run --rm --network "${mailtest_project}_mail" -e FP_ALICE_PASSWORD="$password" \
        -v "$FP_SECRETS_DIR/development-ca.crt:/ca.crt:ro" "$python_image" python -I -c '
import os, smtplib, ssl
from email.message import EmailMessage
with smtplib.SMTP_SSL("mail", 3465, context=ssl.create_default_context(cafile="/ca.crt"), timeout=30) as smtp:
    smtp.login("alice@example.test", os.environ["FP_ALICE_PASSWORD"])
    for subject, body in (("Welcome to the owner-dev test mailbox", "This synthetic message came from alice@example.test."),
                          ("Weekend plans", "Reply to this synthetic message to try threads and sending.")):
        message = EmailMessage()
        message["From"], message["To"], message["Subject"] = "Alice Example <alice@example.test>", "owner@example.test", subject
        message.set_content(body)
        smtp.send_message(message)
print("Delivered 2 synthetic messages to owner@example.test")'
}

install_mail() {
    local request=${1:-mail-native-dev2} version=${2:-1.0.0-dev.2}
    local postgres_image=postgres@sha256:6ffe8a1f493d046f17c6ba72238347d9b9c63bf90d1dd385ecee394942eaf8bc
    local actor image artifact container candidate generation fence principal owner host scope attempt key
    [[ -f "$FP_SECRETS_DIR/bootstrap-complete" && -f "$FP_SECRETS_DIR/app/client.pem" && ! -f "$FP_SECRETS_DIR/mail-complete" ]]
    actor=$(jq -er '.members | keys | if length == 1 then .[0] else error("one bootstrap owner required") end' "$FP_SECRETS_DIR/operator/policy.json")
    image="docker.io/$(docker image inspect "$mail_image" --format '{{index .RepoDigests 0}}')"
    [[ "$image" == *@sha256:* ]]

    artifact=$(mktemp -d)
    container=$(docker create --network none "$mail_web_image" /unused)
    docker cp "$container:/dist/main.js" "$artifact/main.js" >/dev/null
    docker rm "$container" >/dev/null
    docker save "$mail_image" | docker run --rm -i --network none --user "$(id -u):$(id -g)" \
        -v "$FP_SECRETS_DIR/packages:/packages" --entrypoint tar "$postgres_image" \
        --skip-old-files -xf - -C /packages --strip-components=2 --no-same-owner blobs/sha256
    docker run --rm --network none -v "$FP_SECRETS_DIR:/owner" -v "$artifact:/artifacts:ro" -v "$package_source:/mail:ro" \
        -e FP_PUBLISHER_KEY=/owner/ca/calendar-publisher.key "$python_image" sh -ec '
        python -B /mail/package.py /owner "$1" /artifacts/main.js /owner/operator/calendar-trust.json "$3"
        chown "$2:999" /owner/operator/mail-manifest.json /owner/operator/mail-approval.json
        chmod 0640 /owner/operator/mail-manifest.json /owner/operator/mail-approval.json' sh "$image" "$(id -u)" "$version"
    rm "$artifact/main.js"
    rmdir "$artifact"
    candidate=$(operator registry registry catalog stage /bootstrap/mail-manifest.json /packages amd64 | jq -er .candidate)

    configure_mail database
    docker run --rm --network "$network" --user 999:999 -v "$FP_SECRETS_DIR/operator:/bootstrap:ro" \
        -v "$PWD/components/deploy/helm/fuzzypeanut/provision-db.sh:/provision.sh:ro" --entrypoint sh "$postgres_image" -ec '
        export PGHOST=postgres PGSSLMODE=verify-full PGSSLROOTCERT=/bootstrap/ca.crt
        export PGUSER=postgres PGPASSWORD="$(cat /bootstrap/admin-password)"
        sh /provision.sh mail /bootstrap/mail-migration-password /bootstrap/mail-runtime-password >/dev/null'
    docker run --rm --network "$network" --read-only --cap-drop ALL --security-opt no-new-privileges \
        -v "$FP_SECRETS_DIR/operator/mail-url:/bootstrap/url:ro" -v "$FP_SECRETS_DIR/operator/ca.crt:/bootstrap/ca.crt:ro" \
        -e FP_DATABASE_URL_FILE=/bootstrap/url "$mail_image" migrate

    configure_mail policy "$actor"
    operator authorization authorization install-policy owner-mail "$mail_org" 0 /bootstrap/mail-policy.json
    for key in owner-app owner-admin; do
        operator registry registry catalog controller-key admit-gateway "$key" "$mail_org" default "/bootstrap/$key.pub"
    done
    operator registry registry catalog controller-key admit owner-controller "$mail_org" default /bootstrap/owner-controller.pub
    operator registry registry catalog controller-key admit-activator owner-activator "$mail_org" default /bootstrap/owner-activator.pub
    generation=$(operator registry registry catalog approve "$mail_org" "$candidate" amd64 0 /bootstrap/mail-approval.json | jq -er .generation)
    operator registry registry catalog intent "$mail_org" "$candidate" amd64 "$generation" "$request" >/dev/null
    fence=$(operator registry registry catalog prepare-execution "$mail_org" "$request" /packages | jq -er .fence)

    dc up -d --wait --no-deps controller
    principal=$(dc exec -T controller /usr/local/bin/fp-deployment-controller inspect-handoff compose "$mail_org" "$request" "$fence" | jq -er .workloadIdentities.api)
    owner=$(printf '%s' "$mail_org/$request/$fence" | sha256sum | cut -c1-32)
    host="fp-$(printf '%s' "$owner/api" | sha256sum | cut -c1-32)"
    configure_mail workload "$principal" "$host" "$candidate" "$image"
    operator identity identity workload-key admit owner-mail "$principal" "/bootstrap/$principal.pub"
    scope=$(dc exec -T controller /usr/local/bin/fp-deployment-controller application-scope "$mail_org" "$mail_plugin" | tr -d '\r')
    configure_mail inputs "$scope" "$(id -u)"
    mail_test
    dc restart identity authorization app
    dc exec -T controller /usr/local/bin/fp-deployment-controller reconcile-connected compose "$mail_org" "$request" "$fence"
    key=$(od -An -tx1 "$FP_SECRETS_DIR/application-inputs/$scope/secret.mail-credential-key" | tr -d ' \n')
    if dc logs --no-color controller activator 2>&1 | grep "$key" >/dev/null; then echo 'Mail key appeared in controller logs.' >&2; return 1; fi
    for attempt in $(seq 1 30); do
        if dc exec -T activator /usr/local/bin/fp-deployment-controller activate-connected compose "$mail_org" "$request" "$fence"; then
            printf '%s\n%s\n%s\n' "$fence" "$host" "$request" >"$FP_SECRETS_DIR/mail-native-workload"
            touch "$FP_SECRETS_DIR/mail-complete"
            mail_seed
            return
        fi
        sleep 1
    done
    return 1
}
