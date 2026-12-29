# shellcheck shell=bash
# Sourced by the installer test scripts that drive the test browser (Playwright Chromium), which stands in for the
# user's own device. Set browser_image before sourcing.
#
# The browser runs in its own network namespace on Docker's existing default bridge, not on the host network.
# Chromium aborts every request in flight with net::ERR_NETWORK_CHANGED when an interface in its namespace changes,
# and on the host that happens whenever Docker or K3s adds or removes a workload's link, which the controller does
# during browser phases. Creates no Docker network.
#
# The Shells listen on the host's loopback only (FP_BIND, or suite.sh forward on Helm), and Chromium resolves every
# *.localhost name to its own loopback whatever /etc/hosts says. So two TEST-ONLY TCP relays carry ports 8443 and 8444
# for the length of one browser run: one inside the browser's container from its loopback to the bridge gateway, and
# one on the host network from the gateway to the host's loopback. TLS passes through both untouched, and the browser
# keeps the same names, addresses and ports, so certificate, origin and CSP checks are those of a local install.
# Isolated signed suites can set browser_app_port and browser_admin_port when calling browser_run.
# FP_TEST_BROWSER_CGROUP_PARENT, when set, places the browser and the host relay in that cgroup.
: "${browser_image:?Set browser_image before sourcing browser.sh}"
browser_errors=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)/withhold-errors.mjs
browser_gateway=$(docker network inspect bridge --format '{{range .IPAM.Config}}{{.Gateway}}{{end}}')
[[ -n "$browser_gateway" ]] || { echo "Docker's default bridge network reports no gateway address." >&2; exit 1; }
# argv: the address to listen on, the address to connect to, then the ports, each relayed to the same port. Prints
# "ready" once all listen. A raw TCP pipe that keeps half-closed connections open: each side ends the other through
# pipe(), and an error on either destroys both.
# shellcheck disable=SC2016 # JavaScript, expanded by node
browser_relay_script='
const net = require("net")
const [listen, upstream, ...ports] = process.argv.slice(1)
let waiting = ports.length
for (const port of ports.map(Number)) {
  net.createServer({allowHalfOpen: true}, client => {
    const server = net.connect({port, host: upstream, allowHalfOpen: true})
    client.on("error", () => server.destroy())
    server.on("error", () => client.destroy())
    client.pipe(server).pipe(client)
  }).on("error", error => { console.error(`relay ${listen}:${port}: ${error.message}`); process.exit(1) })
    .listen(port, listen, () => { if (--waiting === 0) console.log("ready") })
}'
# Inside the browser's container: start the relay, wait until it listens, then run node with the remaining arguments.
# shellcheck disable=SC2016 # expanded by the container's sh
browser_launch='relay=$1 gateway=$2 app_port=$3 admin_port=$4
shift 4
node -e "$relay" 127.0.0.1 "$gateway" "$app_port" "$admin_port" >/tmp/relay.log 2>&1 &
for _ in $(seq 1 100); do grep -qx ready /tmp/relay.log && exec node --import /withhold-errors.mjs "$@"; sleep 0.1; done
cat /tmp/relay.log >&2
echo "The browser container relay did not start." >&2
exit 1'

# browser_run DOCKER_RUN_OPTIONS... -- SCRIPT ARGS...: run `node SCRIPT ARGS...` in the browser image, off the host
# network, with fp-app.localhost and fp-admin.localhost reaching the Shells through the relays. withhold-errors.mjs, loaded
# first, keeps secrets out of what SCRIPT prints.
browser_run() {
    local options=() cgroup=() status=0 browser_relay
    local app_port=${browser_app_port:-8443} admin_port=${browser_admin_port:-8444}
    while (( $# )) && [[ "$1" != -- ]]; do options+=("$1"); shift; done
    shift
    [[ -z "${FP_TEST_BROWSER_CGROUP_PARENT:-}" ]] || cgroup=(--cgroup-parent "$FP_TEST_BROWSER_CGROUP_PARENT")
    # Keep each relay local to this invocation, even if another suite is running.
    browser_relay=$(docker run -d --network host --user "$(id -u):$(id -g)" "${cgroup[@]}" \
        --entrypoint node "$browser_image" -e "$browser_relay_script" "$browser_gateway" 127.0.0.1 "$app_port" "$admin_port") || return 1
    for _ in $(seq 1 100); do
        docker logs "$browser_relay" 2>/dev/null | grep -qx ready && break
        sleep 0.1
    done
    if ! docker logs "$browser_relay" 2>/dev/null | grep -qx ready; then
        docker logs "$browser_relay" >&2 || true
        docker rm -f "$browser_relay" >/dev/null 2>&1 || true
        echo "The test browser's host relay did not start on $browser_gateway." >&2
        return 1
    fi
    # Fixed host entries for the test's own API requests, which resolve through /etc/hosts.
    docker run --rm --shm-size 512m --user "$(id -u):$(id -g)" -e HOME=/tmp "${cgroup[@]}" \
        --add-host fp-app.localhost:127.0.0.1 --add-host fp-admin.localhost:127.0.0.1 "${options[@]}" \
        -v "$browser_errors:/withhold-errors.mjs:ro" \
        --entrypoint sh "$browser_image" -c "$browser_launch" sh "$browser_relay_script" "$browser_gateway" "$app_port" "$admin_port" "$@" ||
        status=$?
    docker rm -f "$browser_relay" >/dev/null 2>&1 || true
    return "$status"
}
