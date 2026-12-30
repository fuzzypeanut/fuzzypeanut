#!/usr/bin/env bash
# suite.sh outside-access without a platform: configure.py's validation, the Helm policies, the saved settings and the
# Compose networks. outside-access-installed.sh covers an installation.
set -euo pipefail
cd "$(dirname "$0")/../../.."
suite=tools/installer/suite.sh
python_image=$(sed -n "s/^python_image=//p" "$suite")
helm_image=alpine/helm@sha256:a3b9d617c0c30a6c488cebb429c4ba83995a26dc2184599af5fd408a361b2e67
docker run --rm --network none --tmpfs /owner -v "$PWD/tools/installer/configure.py:/configure.py:ro" \
    -v "$PWD/tools/installer/test-outside-access.py:/test.py:ro" "$python_image" python -B /test.py

policy() {
    docker run --rm --network none --user "$(id -u):$(id -g)" --tmpfs /tmp:rw,mode=1777 -e HOME=/tmp \
        -v "$PWD/components/deploy/helm/suite:/chart:ro" "$helm_image" template fuzzypeanut /chart \
        --namespace fuzzypeanut-system --set tag=fixture --set installation=fixture "$@" |
        awk -v name="name: fp-egress-profile-${policy_name:-calendar-subscriptions}\n" 'BEGIN {RS="---\n"} index($0, name)'
}
[[ -z "$(policy)" && -z "$(policy --set-json 'calendarSubscriptions=[]')" ]]
opened=$(policy --set-json 'calendarSubscriptions=[{"cidr":"192.88.99.10/32","ports":[8443]},{"cidr":"2606:4700::1111/128","ports":[443]}]')
grep -q 'egress.fuzzypeanut.io/calendar-subscriptions: approved' <<<"$opened"
grep -A2 'cidr: "192.88.99.10/32"' <<<"$opened" | grep -q 'port: 8443'
grep -A2 'cidr: "2606:4700::1111/128"' <<<"$opened" | grep -q 'port: 443'
[[ $(grep -c 'ipBlock' <<<"$opened") == 2 ]]
echo 'PASS the chart lets Calendar reach only the named addresses on their ports, and nothing without any'

models=$(policy_name=model-servers policy --set-json 'modelServers={"public":true,"servers":[{"cidrs":["10.1.2.3/32","fd12::5/128"],"port":11434}]}')
[[ -z "$(policy_name=model-servers policy)" && $(grep -c 'ipBlock' <<<"$models") == 3 ]]
grep -A2 'cidr: "10.1.2.3/32"' <<<"$models" | grep -q 'port: 11434'
echo 'PASS the chart lets the AI plugin reach only the listed servers and, if allowed, public HTTPS'

work=$(mktemp -d)
project=fp-outside-test-$$
cleanup() {
    docker rm -f "$project-calendar" >/dev/null 2>&1 || true
    docker network rm "$project"_{mail,calendar,files-external,contacts-migration,models} >/dev/null 2>&1 || true
    rm -rf "$work"
}
trap cleanup EXIT
home=$work/home state=$work/home/state settings=$work/home/settings
mkdir -p "$state"
header() { sed -n '/^requested_identity=/,/^for value in "\$FP_APP_HOST"/p' "$suite" | sed '$d'; }
printf 'FP_ORGANIZATION=household\nFP_APP_HOST=a\nFP_ADMIN_HOST=b\nFP_TARGET=compose\nFP_MAIL_PUBLIC_HOSTS=0\n' >"$settings"
chmod 600 "$settings"
[[ "$(export FP_FILES_EXTERNAL_STORAGE=1 FP_MAIL_PUBLIC_HOSTS=1; source <(header); echo "$FP_FILES_EXTERNAL_STORAGE$FP_MAIL_PUBLIC_HOSTS")" == 00 ]]
take() { source <(sed -n "/^$1() {\$/,/^}\$/p" "$suite"); declare -F "$1" >/dev/null; }
fail() { printf 'Error: %s\n' "$*" >&2; exit 1; }
for function in save_setting egress_network egress_networks calendar_subscriptions_open model_servers_open model_network_free server_address show_outside_access teardown; do take "$function"; done
source <(grep '^model_servers_used() {' "$suite")
export FP_MAIL_PUBLIC_HOSTS=0 FP_FILES_EXTERNAL_STORAGE=0 FP_CONTACTS_MIGRATION=0
saved=$(grep -v FP_MAIL "$settings")
save_setting FP_MAIL_PUBLIC_HOSTS 1
save_setting FP_FILES_EXTERNAL_STORAGE 1
save_setting FP_FILES_EXTERNAL_STORAGE 1
[[ "$(bash -c 'echo "$FP_MAIL_PUBLIC_HOSTS$FP_FILES_EXTERNAL_STORAGE"')" == 11 && "$(stat -c %a "$settings")" == 600 ]]
[[ "$(sort "$settings")" == "$(printf '%s\nFP_MAIL_PUBLIC_HOSTS=1\nFP_FILES_EXTERNAL_STORAGE=1\n' "$saved" | sort)" ]]
echo 'PASS a setting is saved once and keeps the others, and the environment does not change it afterwards'

getent() { [[ "$1 $2" == 'ahostsv4 two.test' ]] && printf '192.88.99.1 STREAM two.test\n192.88.99.2 STREAM\n' || [[ "$1 $2" == 'ahostsv6 six.test' ]] && printf '2606:4700::1 STREAM six.test\n'; }
[[ "$(server_address two.test)" == 192.88.99.1 && "$(server_address six.test)" == 2606:4700::1 ]]
if server_address none.test; then echo 'an unknown host has an address' >&2; exit 1; fi
unset -f getent
echo 'PASS add takes the IPv4 address of a host, or its IPv6 address'

source <(grep '^recorded_applications() {' "$suite")
[[ "$(printf 'state/%s\n' workload-mail workload-ai workload-files settings | recorded_applications | paste -sd ' ')" == 'mail files' ]]
echo 'PASS a backup asks for no image of the AI plugin, which is not one of the default applications'

network() { docker network inspect "${project}_$1" --format "{{.$2}}"; }
kinds() { local name; for name in mail calendar files-external contacts-migration models; do network "$name" Internal 2>/dev/null | grep . || echo none; done | paste -sd ' '; }
stop_workload() { docker stop -t 0 "$project-$1" >/dev/null 2>&1 || true; }
stop_applications() { :; }
dc() { :; }
FP_MAIL_PUBLIC_HOSTS=0 FP_FILES_EXTERNAL_STORAGE=0
egress_networks
[[ "$(kinds)" == 'true true true true none' ]]
printf 'fence\n%s\nrequest\n' "$project-calendar" >"$state/workload-calendar"
workload() { docker run -d --name "$project-calendar" --network "${project}_calendar" --entrypoint sleep "$python_image" 600 >/dev/null; }
workload
kept=$(network mail Id)
echo '[{"origin":"https://calendar.example.test:8443","cidr":"192.88.99.10/32","ports":[8443]}]' >"$state/calendar-subscriptions.json"
egress_networks
[[ "$(kinds)" == 'true false true true none' && "$(network mail Id)" == "$kept" ]]
if docker inspect "$project-calendar" >/dev/null 2>&1; then echo 'the container kept its earlier network' >&2; exit 1; fi
show_outside_access >"$work/out"
grep -qx 'calendar-subscriptions   https://calendar.example.test:8443 (192.88.99.10)' "$work/out"
grep -qx 'mail-public-hosts        off' "$work/out"
workload
opened=$(network calendar Id)
egress_networks
[[ "$(network calendar Id)" == "$opened" && "$(docker inspect "$project-calendar" --format '{{.State.Running}}')" == true ]]
echo '[]' >"$state/calendar-subscriptions.json"
egress_networks
[[ "$(kinds)" == 'true true true true none' ]]
FP_MAIL_PUBLIC_HOSTS=1 FP_FILES_EXTERNAL_STORAGE=1
echo '{"public":false,"servers":[{"host":"ollama","port":11434,"cidrs":["10.1.2.3/32"]}]}' >"$state/model-servers.json"
show_outside_access >"$work/out"
grep -qx 'model-servers            ollama:11434' "$work/out"
egress_networks
[[ "$(kinds)" == 'false true false true false' && "$(network calendar Internal)" == true ]]
other() { docker run -d --name "$project-calendar" --network "${project}_models" "$@" --entrypoint sleep "$python_image" 600 >/dev/null; }
opened=$(network models Id)
other
if (model_network_free 0) 2>"$work/err"; then echo 'a used network would be replaced' >&2; exit 1; fi
grep -q 'Nothing was changed' "$work/err"
(model_network_free 1)
docker rm -f "$project-calendar" >/dev/null
other --label fuzzypeanut.io/execution=other
if (model_network_free 1) 2>"$work/err"; then echo 'another plugin would keep the earlier list' >&2; exit 1; fi
grep -q 'uses the model servers (container' "$work/err"
docker rm -f "$project-calendar" >/dev/null
[[ "$(network models Id)" == "$opened" ]]
echo 'PASS the AI plugin has a network only after the first list, and another user of it stops the command first'
echo 'PASS a network opens only for the application whose access is allowed, and closes again'
teardown
if docker network inspect "${project}_mail" >/dev/null 2>&1 || docker network inspect "${project}_files-external" >/dev/null 2>&1 ||
    docker network inspect "${project}_models" >/dev/null 2>&1; then
    echo 'an open network stayed for what is restored' >&2; exit 1
fi
[[ "$(network calendar Internal)" == true ]]
echo 'PASS a restore or a rollback finds no open network of the state before it'
(
    take apply_outside_access
    fp_target=kubernetes
    for function in release sync_inputs stop_workload; do eval "$function() { echo $function; }"; done
    [[ "$(apply_outside_access calendar | paste -sd ' ')" == 'release sync_inputs stop_workload' ]]
)
echo 'PASS on Helm the approved servers reach the cluster, also for a disabled application'
