# shellcheck shell=bash
# Mail shares a connected mailbox, so the member phases need a mail server: a disposable GreenMail, standing in for a
# server on the household network, with a certificate authority made for this run. Sourced by qualify.sh, helm.sh and
# candidate.sh, which set suite and work.
#
#   start_mail_server NAME NETWORK
#       Starts it as container NAME and writes $work/mail-servers.json for suite.sh mail-servers. Sets mail_password,
#       the password of alice@example.test. NETWORK is Mail's internal egress network on Compose, where it is named mail.
#       On Helm it is Docker's default bridge, next to the K3s node: the chart's mail-destinations policy admits it by
#       address, and its certificate names that address.
start_mail_server() {
    local name=$1 network=$2 python greenmail start address
    local named=(--network-alias mail)
    greenmail=greenmail/standalone@sha256:d556b8c7df01ba04a0e0f67dacab2c5f75a61207a51774e0654c179b83a671e1
    python=$(sed -n "s/^python_image=//p" "$suite")
    mkdir -m 0755 "$work/mailserver"
    mail_password="mail-$(od -An -N12 -tx1 /dev/urandom | tr -d ' \n')"
    [[ "$network" != bridge ]] || named=()
    docker pull -q "$greenmail" >/dev/null
    # The certificate can name the address that Docker assigns at start, so the server waits for its keystore before it
    # runs the image's own entrypoint.
    start=$(docker image inspect -f '{{join .Config.Entrypoint " "}} {{join .Config.Cmd " "}}' "$greenmail")
    docker run -d --name "$name" --network "$network" "${named[@]}" \
        --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges --memory 512m \
        -v "$work/mailserver:/certs:ro" -e JAVA_OPTS=-Xmx256m \
        -e GREENMAIL_OPTS="-Dgreenmail.setup.test.all -Dgreenmail.hostname=0.0.0.0 -Dgreenmail.users.login=email -Dgreenmail.users=alice:$mail_password@example.test -Dgreenmail.tls.keystore.file=/certs/mail.p12 -Dgreenmail.tls.keystore.password=qualification" \
        --entrypoint sh "$greenmail" -c "until [ -s /certs/mail.p12 ]; do sleep 1; done; exec $start" >/dev/null
    address=mail
    if [[ "$network" == bridge ]]; then
        address=$(docker inspect -f '{{.NetworkSettings.Networks.bridge.IPAddress}}' "$name")
        [[ "$address" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "GreenMail has no bridge address" >&2; return 1; }
    fi
    docker run --rm --network none --user "$(id -u):$(id -g)" -v "$work/mailserver:/out" -w /out \
        -e NAME="$([[ "$address" == mail ]] && echo DNS || echo IP):$address" "$python" sh -ec '
        openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 2 -subj /CN=qualification-mail-ca \
            -keyout ca.key -out ca.crt 2>/dev/null
        openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj /CN=mail -keyout tls.key -out tls.csr 2>/dev/null
        printf "subjectAltName=%s\nextendedKeyUsage=serverAuth\nbasicConstraints=critical,CA:FALSE\n" "$NAME" >tls.ext
        openssl x509 -req -in tls.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 2 -extfile tls.ext -out tls.crt 2>/dev/null
        openssl pkcs12 -export -in tls.crt -inkey tls.key -name greenmail -passout pass:qualification -out mail.p12.partial
        chmod 0644 mail.p12.partial
        mv mail.p12.partial mail.p12'
    jq -n --rawfile ca "$work/mailserver/ca.crt" --arg address "$address" '{servers: [{id: "household",
        name: "Household mail", ca: $ca,
        imap: {host: $address, port: 3993, security: "tls"}, smtp: {host: $address, port: 3465, security: "tls"},
        domains: ["example.test"]} + if $address == "mail" then {} else {network: "\($address)/32"} end]}' >"$work/mail-servers.json"
}
