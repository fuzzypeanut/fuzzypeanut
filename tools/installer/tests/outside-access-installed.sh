# shellcheck shell=bash
# suite.sh outside-access on a real installation, sourced by qualify.sh (Compose) and helm.sh (Helm), which define pass and
# browser and set suite, work and python_image.
#
# The synthetic calendar server has an address of 192.88.99.0/24. That block counts as public, as the command demands,
# but no network uses it any more (RFC 7526), and here it exists only as a Docker network of this machine.
outside_server=fp-ci-calendar-server
outside_origin=https://calendar.example.test:8443
outside_address=192.88.99.30
export FP_TEST_CALENDAR_ORIGIN=$outside_origin
# outside_start_server NETWORK: starts it on NETWORK, which has the subnet 192.88.99.0/27.
outside_start_server() {
    docker run -d --name "$outside_server" --network "$1" --ip "$outside_address" --user "$(id -u):$(id -g)" --read-only \
        --cap-drop ALL --security-opt no-new-privileges -v "$work/calendar-server:/server:ro" -w /server "$python_image" python -Bc '
import http.server, ssl
server = http.server.ThreadingHTTPServer(("0.0.0.0", 8443), http.server.SimpleHTTPRequestHandler)
context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.load_cert_chain("tls.crt", "tls.key")
server.socket = context.wrap_socket(server.socket, server_side=True)
server.serve_forever()' >/dev/null
}
outside_stop_server() { docker rm -f "$outside_server" >/dev/null 2>&1 || true; }
# outside_expect LABEL off|on: what outside-access shows.
outside_expect() {
    local calendar=$2
    [[ "$2" == off ]] || calendar="$outside_origin ($outside_address)"
    bash "${3:-$suite}" outside-access >"$work/outside-access.out"
    grep -Eqx "mail-public-hosts +$2" "$work/outside-access.out" && grep -Eqx "files-external-storage +$2" "$work/outside-access.out" &&
        grep -E '^calendar-subscriptions ' "$work/outside-access.out" | grep -qF " $calendar" ||
        { cat "$work/outside-access.out" >&2; echo "$1: outside access is not $2" >&2; exit 1; }
}
# outside_opened LABEL: the running installation has the access that outside_access allowed.
outside_opened() {
    local name
    outside_expect "$1" on "${2:-$suite}"
    if [[ "${FP_TARGET:-compose}" == helm ]]; then
        kubectl -n fp-workloads get networkpolicy fp-egress-profile-files-external-storage fp-egress-profile-mail-destinations >/dev/null
        kubectl -n fp-workloads get networkpolicy fp-egress-profile-calendar-subscriptions -o json | jq -e --arg cidr "$outside_address/32" \
            '.spec.egress == [{to: [{ipBlock: {cidr: $cidr}}], ports: [{protocol: "TCP", port: 8443}]}]' >/dev/null
    else
        for name in mail calendar files-external; do
            [[ "$(docker network inspect "${FP_PROJECT:-fuzzypeanut}_$name" --format '{{.Internal}}')" == false ]] ||
                { echo "$1: the network $name is closed" >&2; exit 1; }
        done
    fi
}
# outside_access NETWORK: the whole command, on an installation without outside access. The server stays on NETWORK.
outside_access() {
    outside_expect 'after install' off
    browser subscriptions off
    mkdir -m 0755 "$work/calendar-server"
    docker run --rm --network none --user "$(id -u):$(id -g)" -v "$work/calendar-server:/out" -w /out "$python_image" sh -ec '
        openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 2 -subj /CN=qualification-calendar-ca \
            -keyout ca.key -out ca.crt 2>/dev/null
        openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj /CN=calendar.example.test -keyout tls.key -out tls.csr 2>/dev/null
        printf "subjectAltName=DNS:calendar.example.test\nextendedKeyUsage=serverAuth\nbasicConstraints=critical,CA:FALSE\n" >tls.ext
        openssl x509 -req -in tls.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 2 -extfile tls.ext -out tls.crt 2>/dev/null
        printf "%s\r\n" BEGIN:VCALENDAR VERSION:2.0 PRODID:-//qualification//EN BEGIN:VEVENT UID:outside@example.test \
            DTSTAMP:20260101T000000Z DTSTART:20260102T100000Z DTEND:20260102T110000Z "SUMMARY:Outside" END:VEVENT END:VCALENDAR >calendar.ics'
    jq -n --rawfile ca "$work/calendar-server/ca.crt" --arg origin "$outside_origin" --arg address "$outside_address" \
        '{destinations: [{origin: $origin, address: $address, ca: $ca}]}' >"$work/calendar-servers.json"
    jq '.destinations[0].address = "192.168.1.20"' "$work/calendar-servers.json" >"$work/calendar-servers-internal.json"
    if bash "$suite" outside-access calendar-subscriptions "$work/calendar-servers-internal.json" >"$work/outside-access.out" 2>&1; then
        echo 'outside-access accepted an internal address for Calendar' >&2; exit 1
    fi
    grep -q 'must be one public' "$work/outside-access.out"
    outside_expect 'after a refused address' off
    bash "$suite" outside-access calendar-subscriptions "$work/calendar-servers.json"
    bash "$suite" outside-access mail-public-hosts on
    bash "$suite" outside-access files-external-storage on
    outside_opened 'after outside-access'
    # The server moves: add looks its address up again and keeps its certificate authority. A stand-in answers the lookup.
    mkdir "$work/lookup"
    printf '#!/bin/sh\necho "%s STREAM calendar.example.test"\n' "$outside_address" >"$work/lookup/getent"
    chmod 0755 "$work/lookup/getent"
    jq '.destinations[0].address = "192.88.99.29"' "$work/calendar-servers.json" >"$work/calendar-servers-earlier.json"
    bash "$suite" outside-access calendar-subscriptions "$work/calendar-servers-earlier.json"
    PATH="$work/lookup:$PATH" bash "$suite" outside-access calendar-subscriptions add "${outside_origin#https://}"
    outside_opened 'after add'
    outside_start_server "$1"
    browser subscriptions on
    pass 'outside-access opened Mail, Files and Calendar on the running installation; Calendar subscribed to the named server and refused another, and an internal address was refused'
    # On Compose the network is replaced, which a container that is not the installation's own prevents.
    outside_stop_server
    bash "$suite" outside-access calendar-subscriptions off
    browser subscriptions off
    bash "$suite" outside-access calendar-subscriptions "$work/calendar-servers.json"
    outside_start_server "$1"
    pass 'outside-access calendar-subscriptions off ended every subscription, and the same file allowed it again'
}
