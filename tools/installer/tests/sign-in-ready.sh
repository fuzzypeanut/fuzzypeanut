#!/usr/bin/env bash
# suite.sh waits for the sign-in services as for Identity and Authorization, and health names the one that is not ready.
# The installer's own platform_ready runs against stand-ins that answer over TLS under the services' names. On Helm the
# same check runs in a Pod, so only its command is compared.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
python_image=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
work=$(mktemp -d)
chmod 0755 "$work"
project=fp-ready-$$
trap 'docker rm -f "$project-services" >/dev/null 2>&1 || true
    docker network rm "${project}_postgres" >/dev/null 2>&1 || true; rm -rf -- "$work"' EXIT
pass() { printf 'PASS %s\n' "$*"; }
fail() { printf 'Error: %s\n' "$*" >&2; exit 1; }
extract() { sed -n "/^$2() {\$/,/^}\$/p" "$1"; }
eval "$(sed -n "/^ready_check='/,/'\$/p" tools/installer/suite.sh)"
eval "$(extract tools/installer/suite.sh platform_ready)"
[[ -n "$ready_check" ]] && declare -F platform_ready >/dev/null || { echo 'FAIL the check was not found in the installer' >&2; exit 1; }

FP_SECRETS_DIR=$work/owner
mkdir -p "$FP_SECRETS_DIR/operator"
names=(identity authorization fp-auth admin-auth oidc-app oidc-admin)
docker run --rm --network none --user "$(id -u):$(id -g)" -v "$work:/work" "$python_image" openssl req -x509 -newkey ed25519 -nodes \
    -days 2 -subj /CN=fixture -addext "subjectAltName=$(printf 'DNS:%s,' "${names[@]}" | sed 's/,$//')" \
    -keyout /work/tls.key -out /work/owner/operator/ca.crt 2>/dev/null
docker network create "${project}_postgres" >/dev/null
# Each service answers /health/ready with 503 while the file named after it exists.
aliases=()
for name in "${names[@]}"; do aliases+=(--network-alias "$name"); done
mkdir "$work/broken"
docker run -d --name "$project-services" --network "${project}_postgres" "${aliases[@]}" --user "$(id -u):$(id -g)" \
    -v "$work:/work:ro" "$python_image" python -B -c '
import http.server, pathlib, ssl
class Service(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        name = self.headers["Host"].split(":")[0]
        broken = self.path != "/health/ready" or pathlib.Path("/work/broken", name).exists()
        self.send_response(503 if broken else 200)
        self.end_headers()
server = http.server.ThreadingHTTPServer(("0.0.0.0", 8443), Service)
context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.load_cert_chain("/work/owner/operator/ca.crt", "/work/tls.key")
server.socket = context.wrap_socket(server.socket, server_side=True)
server.serve_forever()' >/dev/null

for provider in 'fp-auth admin-auth' 'oidc-app oidc-admin'; do
    read -ra auth_services <<<"$provider"
    ( platform_ready 60 ) >"$work/out" 2>&1 || { cat "$work/out" >&2; echo "FAIL not ready: $provider" >&2; exit 1; }
    pass "the platform is ready when Identity, Authorization, ${provider/ / and } are"
    for name in identity authorization "${auth_services[@]}"; do
        touch "$work/broken/$name"
        status=0
        ( platform_ready 3 ) >"$work/out" 2>&1 || status=$?
        rm "$work/broken/$name"
        [[ $status != 0 ]] && grep -qx "not ready: $name" "$work/out" && grep -q 'is not ready. See suite.sh status' "$work/out" ||
            { cat "$work/out" >&2; echo "FAIL $name is not ready, status $status" >&2; exit 1; }
        pass "and not while $name answers 503"
    done
done

# Helm: the same script, seconds and services in the Pod's command.
eval "$(extract tools/installer/kubernetes.sh platform_ready)"
for name in sync_runtime release_node_python; do eval "$name() { :; }"; done
architecture() { echo amd64; }
run_pod() { printf '%s\n' "$1" >"$work/pod.json"; }
# shellcheck disable=SC2034
fp_source=release pod_security='{}' container_security='{}' auth_services=(fp-auth admin-auth)
platform_ready 15
jq -e --arg script "$ready_check" '.containers[0].command == ["python", "-B", "-c", $script, "/bootstrap/ca.crt", "15",
    "identity", "authorization", "fp-auth", "admin-auth"]' "$work/pod.json" >/dev/null || { cat "$work/pod.json" >&2; exit 1; }
pass 'on Helm the Pod asks the same services'
