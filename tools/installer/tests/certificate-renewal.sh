# shellcheck shell=bash disable=SC2154
# Sourced by the disposable Compose and Helm qualification drivers. The caller supplies work, suite, FP_HOME, pass(),
# browser(), workloads_running(), on Compose also project, and on Helm forward().
# Certificates last 90 days. The test issues short and expired ones instead of changing a clock.
certificate_tool() {
    docker run --rm -i --network none -v "$FP_HOME/runtime:/owner" -v "$PWD/tools/installer/certificates.py:/certificates.py:ro" \
        -v "$PWD/tools/installer/tests/age-certificates.py:/age.py:ro" "$(sed -n 's/^python_image=//p' "$suite")" python -B "$@"
}
# age_certificates leaves|all DAYS (age-certificates.py): they end in DAYS days, or ended that many days ago. Services read them at a start.
age_certificates() { certificate_tool /age.py "$@"; }
# The serial number of every certificate and authority in the installation's directory.
certificate_files() {
    certificate_tool - <<'FILES'
import sys
sys.path.insert(0, "/")
from certificates import CA, WORKLOAD_CA, leaves, openssl, root
for path in (CA, WORKLOAD_CA, *leaves()):
    print(path.relative_to(root), openssl("x509", "-in", path, "-noout", "-serial").decode().strip())
FILES
}
# served_certificate NAME VALID: the serial number of the certificate that openssl s_client received (its output is the
# input), which the installation CA must verify for VALID more days.
served_certificate() {
    local chain="$work/served.pem"
    sed -n '/BEGIN CERTIFICATE/,/END CERTIFICATE/p' >"$chain"
    [[ -s "$chain" ]] || return 1
    openssl verify -attime $(($(date +%s) + $2 * 86400)) -CAfile "$FP_HOME/runtime/development-ca.crt" \
        -untrusted "$chain" "$chain" >/dev/null || { echo "$1 serves a certificate that the CA does not verify for $2 more days" >&2; exit 1; }
    printf '%s %s\n' "$1" "$(openssl x509 -in "$chain" -noout -serial)"
}
# container_certificate ID ADDRESS...: what the container serves. The host has no address on the network of most
# services, and the administrative Gateway listens on one of its addresses only, so the client joins the container's
# network. A server that wants a client certificate ends the connection after it has shown its own.
container_certificate() {
    docker run --rm --network "container:$1" "$(sed -n 's/^python_image=//p' "$suite")" sh -c '
        for address in "$@"; do
            for port in 8443 8080 7070 5432; do
                starttls=
                [ "$port" != 5432 ] || starttls="-starttls postgres"
                shown=$(timeout 20 openssl s_client -connect "$address:$port" $starttls -showcerts </dev/null 2>/dev/null)
                case "$shown" in *"BEGIN CERTIFICATE"*) echo "$shown"; exit ;; esac
            done
        done' sh "${@:2}" </dev/null
}
# served_certificates VALID: what every platform service and application serves.
served_certificates() {
    local name addresses container port starttls tunnel
    if [[ ${FP_TARGET:-compose} == helm ]]; then
        local space
        for space in fuzzypeanut-system fp-workloads; do
            # A Pod that is still ending would show its earlier certificate.
            for _ in $(seq 1 90); do
                kubectl -n "$space" get pods -o json | jq -e 'any(.items[]; .metadata.deletionTimestamp)' >/dev/null || break
                sleep 1
            done
            while read -r name port <&3; do
                : >"$work/tunnel"
                kubectl -n "$space" port-forward --address 127.0.0.1 "service/$name" ":$port" >"$work/tunnel" 2>&1 </dev/null &
                tunnel=$!
                for _ in $(seq 1 200); do grep -q '^Forwarding from' "$work/tunnel" && break; sleep 0.1; done
                starttls=()
                [[ "$port" != 5432 ]] || starttls=(-starttls postgres)
                port=$(sed -n 's/^Forwarding from 127.0.0.1:\([0-9]*\) .*/\1/p' "$work/tunnel")
                served_certificate "$name" "$1" < <(timeout 20 openssl s_client -connect "127.0.0.1:$port" "${starttls[@]}" \
                    -showcerts </dev/null 2>/dev/null) ||
                    { echo "$name serves no certificate" >&2; cat "$work/tunnel" >&2; exit 1; }
                # It can end by itself when the server closes the connection.
                kill "$tunnel" 2>/dev/null || true
                wait "$tunnel" 2>/dev/null || true
            done 3< <(kubectl -n "$space" get services -o json | jq -r '.items[] | "\(.metadata.name) \(.spec.ports[0].port)"')
        done
        return
    fi
    # A service without a listener (the controllers) is skipped; certificate_renewal checks that the others are there.
    { docker ps -q --filter "label=com.docker.compose.project=$project" --filter label=com.docker.compose.oneoff=False
      docker ps -q --filter label=fuzzypeanut.io/execution --filter "network=${project}_connected"; } |
        xargs docker inspect | jq -r '.[] | (.Config.Labels["com.docker.compose.service"] // .Name[1:]) as $name | .Id as $id |
            [.NetworkSettings.Networks[].IPAddress | select(. != "")] | "\($name) \($id) \(join(" "))"' |
        while read -r name container addresses; do
            # shellcheck disable=SC2086
            served_certificate "$name" "$1" < <(container_certificate "$container" $addresses) || true
        done
}
# all_renewed BEFORE AFTER: the same names, each with another serial number.
all_renewed() {
    diff <(cut -d' ' -f1 "$1" | sort) <(cut -d' ' -f1 "$2" | sort) >&2 || { echo "$2 names other certificates than $1" >&2; exit 1; }
    ! grep -Fxf "$1" "$2" >&2 || { echo 'These certificates were not renewed.' >&2; exit 1; }
}
after_renewal() {
    workloads_running "$1"
    if [[ ${FP_TARGET:-compose} == helm ]]; then forward; fi
    bash "$suite" health >"$work/health.out" 2>&1 || { cat "$work/health.out" >&2; exit 1; }
    ! grep -i 'certificate' "$work/health.out" >&2 || exit 1
    browser verify
}
# Which containers or Pods run, and since when.
running_since() {
    if [[ ${FP_TARGET:-compose} == helm ]]; then
        kubectl get pods -A -o json | jq -r '.items[] | select(.metadata.namespace | IN("fuzzypeanut-system", "fp-workloads")) |
            "\(.metadata.name) \(.status.containerStatuses[0].state.running.startedAt // "")"' | sort
    else
        { docker ps -q --filter "label=com.docker.compose.project=$project"
          docker ps -q --filter label=fuzzypeanut.io/execution --filter "network=${project}_connected"; } | sort -u |
            xargs docker inspect --format '{{.Name}} {{.State.StartedAt}}' | sort
    fi
}
# expired_backup DIRECTORY: a backup whose certificates have all expired, as one is after 90 days. The services keep the
# certificates that they read when they started.
expired_backup() {
    age_certificates all -1
    bash "$suite" backup "$1"
    # Otherwise the restore would have nothing to renew.
    ! certificate_tool /certificates.py check 0 >/dev/null || { echo 'the certificates had not expired in the backup' >&2; exit 1; }
    certificate_tool /certificates.py reissue 91 >/dev/null
}
# After its restore.
renewed_by_restore() {
    certificate_tool /certificates.py check 80 >/dev/null || { echo 'The restore did not renew every certificate.' >&2; exit 1; }
    pass 'the restore of a backup whose certificates had expired renewed all of them'
}
certificate_renewal() {
    local name end document status started
    # A start would renew them, so on Compose the services are restarted without the installer. On Helm they go on with
    # the certificates in their Secrets, and only the installation's own files are due.
    age_certificates leaves 5
    if [[ ${FP_TARGET:-compose} != helm ]]; then
        certificate_tool /certificates.py announce
        { docker ps -q --filter "label=com.docker.compose.project=$project"
          docker ps -q --filter label=fuzzypeanut.io/execution --filter "network=${project}_connected"; } | sort -u |
            xargs -P 8 -n 1 docker restart >/dev/null
        for _ in $(seq 1 60); do bash "$suite" health >/dev/null 2>&1 && break; sleep 5; done
    fi
    bash "$suite" health >"$work/health.out" 2>&1 || { cat "$work/health.out" >&2; exit 1; }
    grep -q 'Warning: a certificate expires within 35 days. Run: .* reissue-certificates' "$work/health.out"
    served_certificates 0 | sort >"$work/served.before"
    for name in identity fp-auth admin-auth authorization audit registry app admin postgres storage; do
        grep -q "^$name " "$work/served.before" || { echo "$name serves no certificate" >&2; exit 1; }
    done
    [[ $(grep -c '^fp-[0-9a-f]\{32\} ' "$work/served.before") == 8 ]] || { cat "$work/served.before" >&2; exit 1; }
    # The administrative Gateway serves the date to its Shell.
    end=$(curl -sk "https://127.0.0.1:${browser_admin_port:-8444}/api/v1/auth/methods" | jq -er .certificatesExpireAt)
    [[ ${FP_TARGET:-compose} == helm ]] || (($(date -d "$end" +%s) - $(date +%s) <= 5 * 86400)) ||
        { echo "the administrative Gateway names $end" >&2; exit 1; }
    certificate_files >"$work/files.before"
    # A member keeps a document open meanwhile.
    rm -f "$work"/document-{open,away,back}
    browser open_document &
    document=$!
    until [[ -e "$work/document-open" ]]; do kill -0 "$document" || exit 1; sleep 1; done
    started=$SECONDS status=0
    bash "$suite" reissue-certificates --if-due >"$work/renewal.out" 2>&1 &
    end=$!
    while kill -0 "$end" 2>/dev/null; do
        curl -sk --max-time 2 -o /dev/null "https://127.0.0.1:${browser_app_port:-8443}/" || : >"$work/document-away"
        sleep 1
    done
    wait "$end" || status=$?
    cat "$work/renewal.out"
    [[ "$status" == 0 && -e "$work/document-away" ]] || { echo "the renewal ended with $status" >&2; exit 1; }
    pass "the renewal took $((SECONDS - started)) s, with every application running again"
    if [[ ${FP_TARGET:-compose} == helm ]]; then forward; fi
    : >"$work/document-back"
    wait "$document"
    served_certificates 60 | sort >"$work/served.after"
    all_renewed "$work/served.before" "$work/served.after"
    certificate_files >"$work/files.after"
    # The authorities are not due yet.
    all_renewed <(sed 1,2d "$work/files.before") <(sed 1,2d "$work/files.after")
    diff <(sed 2q "$work/files.before") <(sed 2q "$work/files.after") >&2
    running_since >"$work/since"
    bash "$suite" reissue-certificates --if-due | grep 'Nothing was changed' >/dev/null
    diff "$work/since" <(running_since) >&2 || { echo 'reissue-certificates --if-due restarted something that was not due' >&2; exit 1; }
    after_renewal 'after reissue-certificates'
    pass 'health announced the end of the certificates; reissue-certificates renewed every one of the platform, PostgreSQL, the object storage and the applications, no service serves an old one, and session and data stay'

    age_certificates all -1
    if bash "$suite" health >"$work/health.out" 2>&1; then echo 'health passed with expired certificates' >&2; exit 1; fi
    grep -q 'A certificate has expired.* Run: .* reissue-certificates' "$work/health.out" || { cat "$work/health.out" >&2; exit 1; }
    bash "$suite" stop
    certificate_files >"$work/files.before"
    bash "$suite" start
    served_certificates 60 | sort >"$work/served.after"
    all_renewed "$work/served.before" "$work/served.after"
    certificate_files >"$work/files.after"
    all_renewed "$work/files.before" "$work/files.after"
    after_renewal 'after a start with expired certificates'
    pass 'with every certificate and both authorities expired, health names reissue-certificates, and start renews them all and brings back the suite with its session and data'
}
