#!/usr/bin/env bash
# Complete-suite qualification of the Helm path (FP_TARGET=helm) on a disposable Restricted K3s node in Docker, on a
# hosted CI runner. Installs from this checkout through the local source, enrolls the administrator in Chromium through
# suite.sh forward, opens all seven applications, installs the IN-8 Ledger plugin from a second local source in the
# Shells only, qualifies a second member, then verifies an idempotent rerun, stop and start, the cluster binding, an
# interrupted update, update and rollback across a chart change, backup, an update with a disabled application that is
# enabled afterwards, removal and restore with synthetic data, and operator recovery of the first administrator, while a
# foreign Deployment and Service in fp-workloads must survive every one of them. Destroys the node and installation it
# creates.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
export FP_HOME=${FP_HOME:?Set FP_HOME to a disposable directory}
evidence=${FP_EVIDENCE:-$FP_HOME-evidence}
browser_image=${FP_TEST_BROWSER_IMAGE:?Build components/shell/tests/Dockerfile and set FP_TEST_BROWSER_IMAGE}
suite=tools/installer/suite.sh
node=fp-ci-k3s
mkdir -p "$evidence"
work=$(mktemp -d)
chmod 0755 "$work"
results="$evidence/qualification.txt"
pass() { printf 'PASS %s\n' "$*" | tee -a "$results"; }
measure() { printf 'MEASURE %s\n' "$*" | tee -a "$results"; }
# shellcheck source=tools/installer/tests/browser.sh
source tools/installer/tests/browser.sh
browser() {
    browser_run -e FP_APP_ORIGIN=https://fp-app.localhost:8443 -e FP_ADMIN_ORIGIN=https://fp-admin.localhost:8444 \
        -e FP_ORGANIZATION=household -e FP_TEST_MAIL_PASSWORD -v "$work:/state" -v "$evidence:/evidence" \
        -v "$PWD/tools/installer/tests/${browser_script:-suite-browser.mjs}:/fixture-test/test.mjs:ro" -- \
        /fixture-test/test.mjs "$@" | tee -a "$results"
}
# suite.sh forward follows the Services' current Pods only from when it starts, so restart it after Pods change.
forwarder=
forward() {
    [[ -z "$forwarder" ]] || { kill "$forwarder" 2>/dev/null || true; wait "$forwarder" 2>/dev/null || true; }
    bash "$suite" forward >"$work/forward.log" 2>&1 &
    forwarder=$!
    for _ in $(seq 1 30); do
        curl -sk --max-time 2 -o /dev/null https://127.0.0.1:8443/ && curl -sk --max-time 2 -o /dev/null https://127.0.0.1:8444/ && return
        sleep 1
    done
    cat "$work/forward.log" >&2
    return 1
}
# The seven applications and the Ledger plugin each have a ready workload of this installation.
workloads_running() {
    local ready
    for _ in $(seq 1 90); do
        ready=$(kubectl -n fp-workloads get deployments -l fuzzypeanut.io/installation -o json |
            jq '[.items[] | select((.status.readyReplicas // 0) >= 1)] | length')
        [[ "$ready" == 8 ]] && break
        sleep 2
    done
    [[ "$ready" == 8 ]] || { bash "$suite" status; echo "Expected 8 ready workloads, found $ready" >&2; exit 1; }
    pass "$1: all seven applications and the Ledger plugin have a ready workload"
}
# The application input Secret name of PLUGIN in the household organization (fp-application-/fp-generated- + 48 hex).
scope_hash() { printf 'fp.application.v1\0household\0%s' "$1" | sha256sum | cut -c1-48; }
# The running Pod of the workload whose application-inputs volume names Secret SECRET, as JSON.
pod_with() {
    kubectl -n fp-workloads get pods --field-selector=status.phase=Running -o json | jq -ce --arg secret "$1" '
        [.items[] | select([.spec.volumes[] | select(.name == "application-inputs")
            | (.secret.secretName // empty), (.projected.sources[]?.secret.name // empty)] | index($secret))][0]'
}
# PostgreSQL connections by role, and any restart or OOM kill of its container (memory evidence, as on Compose).
postgres_evidence() {
    measure "PostgreSQL connections $1: $(kubectl -n fuzzypeanut-system exec statefulset/postgres -- sh -c \
        'PGPASSWORD="$(cat /run/fp/admin-password)" psql -U postgres -AtF= -c "SELECT usename, count(*) FROM pg_stat_activity WHERE backend_type='"'client backend'"' GROUP BY 1 ORDER BY 2 DESC"' \
        2>/dev/null | tr '\n' ' ')"
    measure "PostgreSQL container $1: $(kubectl -n fuzzypeanut-system get pod postgres-0 -o jsonpath='restarts {.status.containerStatuses[0].restartCount}, last termination {.status.containerStatuses[0].lastState.terminated.reason}, limit {.spec.containers[0].resources.limits.memory}')"
    kubectl -n fuzzypeanut-system logs statefulset/postgres 2>&1 | grep -A3 -E 'terminated by signal|out of memory' >>"$evidence/postgres-crashes.txt" || true
}
registry_sql() {
    kubectl -n fuzzypeanut-system exec statefulset/postgres -- sh -c \
        'PGPASSWORD="$(cat /run/fp/admin-password)" psql -U postgres -d fp_registry -Atc "$0"' "$1"
}
cleanup() {
    [[ -z "$forwarder" ]] || kill "$forwarder" 2>/dev/null || true
    docker rm -f fp-ci-mailserver >/dev/null 2>&1 || true
    if declare -F migration_cleanup >/dev/null; then migration_cleanup; fi
    [[ ! -d "$work/newer" ]] || git worktree remove --force "$work/newer" >/dev/null 2>&1 || true
}
trap cleanup EXIT

# The disposable node: K3s with its Restricted-capable admission, kube-router NetworkPolicy enforcement and
# local-path volumes. Its API is published on loopback only.
bash tools/installer/tests/k3s-node.sh "$node" "$work/kubeconfig"
export KUBECONFIG=$work/kubeconfig FP_TARGET=helm FP_CTR="docker exec -i $node ctr"
kubectl version | tee -a "$results"

source tools/installer/tests/interrupt-install.sh
for stage in "${interruptions[@]}"; do interrupt_install "$stage"; done
request=$(cat "$FP_HOME/state/request/spreadsheets")
[[ -n "$request" ]]
started=$(date +%s)
bash "$suite" install | tee "$work/install.out"
[[ "$(cat "$FP_HOME/state/request/spreadsheets")" == "$request" ]]
pass "Helm resumed all ${#interruptions[@]} interrupted stages and reused the submitted Spreadsheets request"
measure "Helm final resume after interrupted installs: $(( $(date +%s) - started )) s"
grep -q 'installed with all seven applications' "$work/install.out"
pass 'Helm install completed without manual steps and printed the enrollment invitation'
bash tools/installer/tests/workload-ca-chain.sh "$FP_HOME/runtime" "$(sed -n "s/^python_image=//p" "$suite")" | tee -a "$results"
pass 'the installation CA admits one workload intermediate CA under OpenSSL strict path validation, and no second'
bash tools/installer/tests/input-key.sh "$FP_HOME/runtime" "$(sed -n "s/^python_image=//p" "$suite")" | tee -a "$results"
bash "$suite" status | tee -a "$results"
[[ $(kubectl get namespace fuzzypeanut-system -o jsonpath='{.metadata.labels.pod-security\.kubernetes\.io/enforce}') == restricted ]]
[[ $(kubectl get namespace fp-workloads -o jsonpath='{.metadata.labels.pod-security\.kubernetes\.io/enforce}') == restricted ]]
[[ $(kubectl -n fp-workloads get deployments -o name | wc -l) == 7 ]]
# Only the chart's operator profiles (fp-egress-profile-*); no per-workload policy written by the installer.
[[ -z "$(kubectl -n fp-workloads get networkpolicies -o name | grep '/fp-egress-' | grep -v '/fp-egress-profile-' || true)" ]]
pass 'the seven applications were installed from the local source: the controller provisioned, enrolled and started each, with no installer-written workload credentials or egress policies'
# Operator inputs and controller-generated secrets reach the running workloads through the projected input volume:
# Files' operator Secret (storage credential and egress document), Mail's generated sealing key.
files=$(pod_with "fp-application-$(scope_hash org.fuzzypeanut.files)")
jq -e '[.spec.volumes[] | select(.name == "application-inputs") | .secret.items[].key] | sort ==
    ["egress.files-external-storage.json", "egress.files-object-storage.json", "secret.files-external-storage-credential",
     "secret.files-storage-credential"]' <<<"$files" >/dev/null
jq -e '.metadata.labels["egress.fuzzypeanut.io/files-object-storage"] == "approved"
    and .metadata.labels["egress.fuzzypeanut.io/files-external-storage"] == "approved"' <<<"$files" >/dev/null
# PRD 0048 E-16: without FP_FILES_EXTERNAL_STORAGE=1 no policy lets Files reach external storage.
if kubectl -n fp-workloads get networkpolicy fp-egress-profile-files-external-storage >/dev/null 2>&1; then exit 1; fi
mail=$(pod_with "fp-generated-$(scope_hash org.fuzzypeanut.mail)")
jq -e --arg operator "fp-application-$(scope_hash org.fuzzypeanut.mail)" '[.spec.volumes[] | select(.name == "application-inputs")
    | .projected.sources[].secret | {name, keys: [.items[].key]}] | (map(.name) | index($operator)) != null and
    (map(select(.name | startswith("fp-generated-")) | .keys) == [["secret.mail-credential-key"]])' <<<"$mail" >/dev/null
pass 'Files runs with its operator Secret and approved egress label, and Mail with its generated sealing key projected beside its operator Secret'
postgres_evidence 'after install'
kubectl -n fuzzypeanut-system get deployment admin -o json |
    jq -e '.spec.template.metadata.labels["fuzzypeanut.io/component"] == "gateway"' >/dev/null
pass 'the administrative Gateway is a permitted client of enrolled workloads'
agent=system:serviceaccount:fuzzypeanut-system:controller
[[ "$(kubectl --as="$agent" -n fp-workloads auth can-i get secrets || true)" == no ]]
[[ "$(kubectl --as="$agent" -n fuzzypeanut-system auth can-i get secrets || true)" == no ]]
[[ "$(kubectl --as="$agent" -n fp-workloads auth can-i update networkpolicies || true)" == no ]]
pass 'both namespaces enforce Restricted Pod Security, seven workloads run in fp-workloads, and the controller cannot read Secrets or change NetworkPolicies'

source tools/installer/tests/registry-outage.sh
registry_outage
forward
bash "$suite" health
install -m 0600 "$FP_HOME/runtime/credentials/enrollment-invitation" "$work/enrollment-invitation"
browser enroll
browser settings
browser apps
# PRD 0031 acceptance 1 (IN-8) on Kubernetes: a second local source offers a plugin that needs a database and an
# administrator secret; the administrator adds and installs it in the Shells only. The operator copies the source into
# the cluster with sync-sources and, as the operator mirror of decision Q5, puts the plugin's image in the node.
bash tools/installer/tests/fixture-source.sh "$FP_HOME" "$work" >/dev/null
docker save fuzzypeanut-fixture-ledger:test | $FP_CTR -n k8s.io images import - >/dev/null
ledger_image=$(jq -r --arg arch "$(docker version --format '{{.Server.Arch}}')" \
    '.plugins[0].versions[0].images[0] | "\(.repository | sub("^docker.io/"; "docker.io/library/"))@\(.platforms[$arch])"' \
    "$work/fixture-keys/index-unsigned.json")
$FP_CTR -n k8s.io images tag --force docker.io/library/fuzzypeanut-fixture-ledger:test "$ledger_image" >/dev/null
bash "$suite" sync-sources
browser plugin
workloads_running 'after the Ledger install'
ledger=$(pod_with "fp-generated-$(scope_hash net.example.ledger)")
jq -e '[.spec.volumes[] | select(.name == "application-inputs") | .projected.sources[].secret | {name, keys: [.items[].key]}]
    | length == 1 and .[0].keys == ["secret.admin-token"]' <<<"$ledger" >/dev/null
jq -e '.spec.containers[0].volumeMounts | any(.name == "application-inputs" and .mountPath == "/run/fp/application" and .readOnly)' \
    <<<"$ledger" >/dev/null
credentials=$(jq -r '.spec.volumes[] | select(.name == "workload-credentials") | .secret.secretName' <<<"$ledger")
kubectl -n fp-workloads get secret "$credentials" -o jsonpath='{.data.application\.json}' | base64 -d |
    jq -e '.databaseUrl | test("^postgresql://fp_a[0-9a-f]{16}_r:[0-9a-f]{64}@postgres[.]fuzzypeanut-system[.]svc[.]cluster[.]local:5432/fp_a[0-9a-f]{16}$")' >/dev/null
pass 'the running Ledger Pod mounts its administrator secret from the controller'"'"'s projected fp-generated Secret, and its enrolled application.json carries the derived runtime databaseUrl at the cluster name of PostgreSQL'
# Mail shares a connected mailbox, and PRD 0042 CA-7 needs one for Compose email, so the member and actions phases
# need a mail server, as on Compose: a disposable GreenMail outside the cluster, on Docker's default bridge next to the
# K3s node, standing in for a server on the household network. mail-servers approves it by address: the chart's
# mail-destinations policy then admits only its address and its two ports, and its certificate names that address.
mail_server=fp-ci-mailserver
python_image=$(sed -n "s/^python_image=//p" "$suite")
mkdir -m 0755 "$work/mailserver"
mail_password="mail-$(od -An -N12 -tx1 /dev/urandom | tr -d ' \n')"
greenmail=greenmail/standalone@sha256:d556b8c7df01ba04a0e0f67dacab2c5f75a61207a51774e0654c179b83a671e1
docker pull -q "$greenmail" >/dev/null
# The certificate must name the address Docker assigns at start, so the server waits for its keystore before running
# the image's own entrypoint.
greenmail_start=$(docker image inspect -f '{{join .Config.Entrypoint " "}} {{join .Config.Cmd " "}}' "$greenmail")
docker run -d --name "$mail_server" --network bridge \
    --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges --memory 512m \
    -v "$work/mailserver:/certs:ro" -e JAVA_OPTS=-Xmx256m \
    -e GREENMAIL_OPTS="-Dgreenmail.setup.test.all -Dgreenmail.hostname=0.0.0.0 -Dgreenmail.users.login=email -Dgreenmail.users=alice:$mail_password@example.test -Dgreenmail.tls.keystore.file=/certs/mail.p12 -Dgreenmail.tls.keystore.password=qualification" \
    --entrypoint sh "$greenmail" -c "until [ -s /certs/mail.p12 ]; do sleep 1; done; exec $greenmail_start" >/dev/null
mail_address=$(docker inspect -f '{{.NetworkSettings.Networks.bridge.IPAddress}}' "$mail_server")
[[ "$mail_address" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "GreenMail has no bridge address" >&2; exit 1; }
docker run --rm --network none --user "$(id -u):$(id -g)" -v "$work/mailserver:/out" -w /out -e ADDRESS="$mail_address" \
    "$python_image" sh -ec '
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 2 -subj /CN=qualification-mail-ca \
        -keyout ca.key -out ca.crt 2>/dev/null
    openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj /CN=mail -keyout tls.key -out tls.csr 2>/dev/null
    printf "subjectAltName=IP:%s\nextendedKeyUsage=serverAuth\nbasicConstraints=critical,CA:FALSE\n" "$ADDRESS" >tls.ext
    openssl x509 -req -in tls.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 2 -extfile tls.ext -out tls.crt 2>/dev/null
    openssl pkcs12 -export -in tls.crt -inkey tls.key -name greenmail -passout pass:qualification -out mail.p12.partial
    chmod 0644 mail.p12.partial
    mv mail.p12.partial mail.p12'
jq -n --rawfile ca "$work/mailserver/ca.crt" --arg address "$mail_address" '{servers: [{id: "household",
    name: "Household mail", ca: $ca, network: "\($address)/32",
    imap: {host: $address, port: 3993, security: "tls"}, smtp: {host: $address, port: 3465, security: "tls"},
    domains: ["example.test"]}]}' >"$work/mail-servers.json"
# Without network, Helm refuses the server and changes nothing.
jq 'del(.servers[0].network)' "$work/mail-servers.json" >"$work/mail-servers-no-network.json"
if bash "$suite" mail-servers "$work/mail-servers-no-network.json" >"$work/mail-servers.out" 2>&1; then
    echo 'mail-servers accepted a server without network on Helm' >&2; exit 1
fi
grep -q 'on Helm each server needs network' "$work/mail-servers.out"
if kubectl -n fp-workloads get networkpolicy fp-egress-profile-mail-destinations >/dev/null 2>&1; then
    echo 'a refused mail-servers left a mail-destinations policy' >&2; exit 1
fi
bash "$suite" mail-servers "$work/mail-servers.json"
kubectl -n fp-workloads get networkpolicy fp-egress-profile-mail-destinations -o json | jq -e --arg cidr "$mail_address/32" '
    .spec.egress == [{to: [{ipBlock: {cidr: $cidr}}], ports: [{protocol: "TCP", port: 3465}, {protocol: "TCP", port: 3993}]}]' >/dev/null
pass 'mail-servers on Helm refused a server without network, then approved the private mail server; the chart'"'"'s mail-destinations policy admits only its address on ports 3465 and 3993, and Mail restarted'
# A block that Python reads but Kubernetes refuses is refused before anything changes: the approved networks, Mail's
# destinations and the policy stay as they were, so later releases still render.
mail_egress_state() {
    sha256sum "$FP_HOME/state/mail-egress.json" &&
    kubectl -n fp-workloads get secret "fp-application-$(scope_hash org.fuzzypeanut.mail)" -o jsonpath='{.data}' &&
    kubectl -n fp-workloads get networkpolicy fp-egress-profile-mail-destinations -o jsonpath='{.spec}'
}
before=$(mail_egress_state)
for refused in 192.168.1.0/255.255.255.0 192.168.1.0/0.0.0.255 192.168.1.0/024 fe80::1%eth0/128; do
    jq --arg network "$refused" '.servers[0].network = $network' "$work/mail-servers.json" >"$work/mail-servers-refused.json"
    if bash "$suite" mail-servers "$work/mail-servers-refused.json" >"$work/mail-servers.out" 2>&1; then
        echo "mail-servers accepted the network $refused" >&2; exit 1
    fi
    grep -q 'write network as' "$work/mail-servers.out"
    [[ "$(mail_egress_state)" == "$before" ]] || { echo "refusing the network $refused changed the approved state" >&2; exit 1; }
done
pass 'mail-servers on Helm refused a dotted mask, a host mask, a padded prefix and a scoped address, and left the approved networks, Mail'"'"'s destinations and the policy unchanged'
workloads_running 'after mail-servers'
FP_TEST_MAIL_PASSWORD=$mail_password browser members
# PRD 0042: Contacts shows the actions Calendar and Mail contribute, and each opens its provider's composer, with the
# administrator's mailbox still connected for Compose email (CA-7).
browser actions
docker rm -f "$mail_server" >/dev/null
browser carddav
browser webdav
bash tools/installer/tests/webdav-sync.sh "$work" | tee -a "$results"
browser webdav_revoke
browser seed
browser verify
# PRD 0012-4: shared-calendar CalDAV writes through the Gateway with connected-device passwords of six new members.
browser_script=foundation-applications.mjs browser accounts
browser_script=foundation-applications.mjs browser caldav

bash "$suite" install | tee "$work/rerun.out"
grep -q 'already installed' "$work/rerun.out"
pass 'rerunning install on a finished Helm installation changed nothing'
bash tools/installer/tests/check-suite-dependencies.sh "fuzzypeanut-registry:$(cat "$FP_HOME/tag")" "$FP_HOME/runtime/operator"

bash "$suite" stop
[[ -z $(kubectl -n fuzzypeanut-system get pods -l app.kubernetes.io/part-of=fuzzypeanut --field-selector=status.phase=Running -o name) ]]
# Simulate kubelet image garbage collection while a workload is stopped.
# Remove only this test's locally built Contacts tag and approved digest alias.
contacts_image=$(sed -n '5p' "$FP_HOME/state/workload-contacts")
[[ "$contacts_image" =~ ^docker[.]io/fuzzypeanut-contacts@sha256:[0-9a-f]{64}$ ]]
contacts_reference=docker.io/library/${contacts_image#docker.io/}
$FP_CTR -n k8s.io images rm "$contacts_reference" "docker.io/library/fuzzypeanut-contacts:$(cat "$FP_HOME/tag")" >/dev/null
[[ -z $($FP_CTR -n k8s.io images ls -q "name==$contacts_reference") ]]
# Also check the window between submission and readiness. The rollout client
# here reports a miss until the real node has the exact alias again.
(
    home=$FP_HOME
    auth_services=()
    check_shells() { :; }
    source tools/installer/kubernetes.sh
    fp_source=local
    FP_SECRETS_DIR=$FP_HOME/runtime
    FP_SUITE_TAG=$(cat "$FP_HOME/tag")
    kubectl() {
        [[ "$*" == *" rollout status deployment/$contacts_host "* ]] || exit 1
        node_ctr images ls -q "name==$contacts_reference" | grep -Fx "$contacts_reference" >/dev/null
    }
    contacts_host=$(sed -n '2p' "$FP_HOME/state/workload-contacts")
    workload_ready "$contacts_host" contacts "$contacts_image" "$FP_SUITE_TAG"
)
# Restart also needs the platform images, before application reconciliation.
controller_image="docker.io/library/fuzzypeanut-deployment-controller:$(cat "$FP_HOME/tag")"
$FP_CTR -n k8s.io images rm "$controller_image" >/dev/null
[[ -z $($FP_CTR -n k8s.io images ls -q "name==$controller_image") ]]
$FP_CTR -n k8s.io images rm "$contacts_reference" "docker.io/library/fuzzypeanut-contacts:$(cat "$FP_HOME/tag")" >/dev/null
bash "$suite" start
workloads_running 'after stop and start'
forward
bash "$suite" health
browser verify
pass 'stop and start on Kubernetes preserved the account, session and data'

# Objects of something else in the shared workload namespace, shaped to pass the controller's admission policy.
foreign=fp-f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0
kubectl apply -f - <<MANIFEST
apiVersion: apps/v1
kind: Deployment
metadata: {name: $foreign, namespace: fp-workloads, labels: {fuzzypeanut.io/execution: f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0}}
spec:
  replicas: 1
  selector: {matchLabels: {fuzzypeanut.io/workload: $foreign}}
  template:
    metadata: {labels: {fuzzypeanut.io/workload: $foreign}}
    spec:
      automountServiceAccountToken: false
      volumes:
        - name: workload-credentials
          secret:
            secretName: fp-workload-f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0
            items: [{key: tls.crt, path: tls.crt}, {key: tls.key, path: tls.key}, {key: gateway-ca.crt, path: gateway-ca.crt},
                    {key: readiness.pk8, path: readiness.pk8}]
      containers:
        - name: foreign
          image: docker.io/library/foreign@sha256:f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0
          resources: {limits: {cpu: 10m, memory: 16Mi}}
          ports: [{containerPort: 8443}]
          securityContext: {readOnlyRootFilesystem: true}
          volumeMounts: [{name: workload-credentials, mountPath: /run/fp/workload, readOnly: true}]
---
apiVersion: v1
kind: Service
metadata: {name: $foreign, namespace: fp-workloads, labels: {fuzzypeanut.io/execution: f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0}}
spec: {type: ClusterIP, selector: {fuzzypeanut.io/workload: $foreign}, ports: [{port: 8443}]}
MANIFEST
foreign_intact() { kubectl -n fp-workloads get "deployment/$foreign" "service/$foreign" -o name >/dev/null; }

# The installation keeps to the cluster it was installed on: a changed current context does not move it, and a context
# that now reaches another API server is refused before anything changes.
server=$(kubectl config view -o jsonpath='{.clusters[?(@.name=="default")].cluster.server}')
kubectl config set-cluster elsewhere --server=https://127.0.0.1:1 >/dev/null
kubectl config set-context elsewhere --cluster=elsewhere --user=default >/dev/null
kubectl config use-context elsewhere >/dev/null
bash "$suite" status >/dev/null
kubectl config use-context default >/dev/null
pass 'with another current context, suite.sh still operated the cluster the installation is bound to'
kubectl config set-cluster default --server=https://localhost:6443 >/dev/null
if bash "$suite" remove --delete-data >"$work/refused.out" 2>&1; then cat "$work/refused.out"; exit 1; fi
kubectl config set-cluster default --server="$server" >/dev/null
grep -q 'no longer reaches the cluster' "$work/refused.out"
[[ -f "$FP_HOME/settings" ]]
helm status fuzzypeanut -n fuzzypeanut-system >/dev/null
[[ $(kubectl -n fp-workloads get deployments -l fuzzypeanut.io/installation -o name | wc -l) == 8 ]]
pass 'remove --delete-data through a context that reaches another API server was refused and changed nothing'

# Update to a newer revision whose chart differs, interrupt it, and let the next update roll it back; then update
# and roll back. The earlier revision's own chart must restore it: the newer chart's annotation must be gone.
old=$(git rev-parse --short=12 HEAD)
git worktree add --detach "$work/newer" HEAD >/dev/null
sed -i 's|^  name: {{ .name }}$|  name: {{ .name }}\n  annotations: {fuzzypeanut.io/qualification: newer-chart}|' \
    "$work/newer/components/deploy/helm/suite/templates/_helpers.tpl"
# Bump the provider alone. The updater must retain and restore its unchanged required consumer too.
manifest="$work/newer/compat/suite.json"
jq '(.components[] | select(.id == "org.fuzzypeanut.contacts") | .version) |=
    (split(".") | .[-1] |= (tonumber + 1 | tostring) | join("."))' "$manifest" >"$work/suite.json"
cp "$work/suite.json" "$manifest"
git -C "$work/newer" -c user.name=qualification -c user.email=qualification@invalid \
    commit -q -sam 'Qualification of a chart change and Contacts replacement with Calendar installed'
new=$(git -C "$work/newer" rev-parse --short=12 HEAD)
marker() { kubectl -n fuzzypeanut-system get deployment identity -o jsonpath='{.metadata.annotations.fuzzypeanut\.io/qualification}'; }
[[ -z "$(marker)" ]]

setsid bash "$work/newer/$suite" update >"$work/interrupted.out" 2>&1 &
updater=$!
for _ in $(seq 1 3600); do
    grep -q 'Retired the affected applications and retained their data' "$work/interrupted.out" && break
    kill -0 "$updater" 2>/dev/null || { cat "$work/interrupted.out"; echo 'The update ended before it could be interrupted.' >&2; exit 1; }
    sleep 1
done
grep -q 'Retired the affected applications and retained their data' "$work/interrupted.out"
kill -KILL -- "-$updater"
wait "$updater" 2>/dev/null || true
[[ -f "$FP_HOME/update-in-progress" ]]
pass "killed update $old -> $new after Calendar and Contacts were retired"
if bash "$work/newer/$suite" update >"$work/recovery.out" 2>&1; then cat "$work/recovery.out"; exit 1; fi
cat "$work/recovery.out" | tee -a "$results"
[[ $(cat "$FP_HOME/tag") == "$old" && ! -e "$FP_HOME/update-in-progress" ]]
[[ -z "$(marker)" ]]
forward
bash "$suite" health
browser signin
browser verify
foreign_intact
pass 'the next update rolled the interrupted update back to the earlier revision and its chart, with the account and data'

bash "$suite" status >/dev/null
mail_fence=$(sed -n '1p;3p' "$FP_HOME/state/workload-mail")
[[ -n "$mail_fence" ]]
calendar_digest=$(jq -er .version.manifest.digest "$FP_HOME/runtime/operator/source-entries/calendar.json")
started=$(date +%s)
bash "$work/newer/$suite" update | tee "$work/update.out"
measure "Helm update $old -> $new: $(( $(date +%s) - started )) s"
[[ $(cat "$FP_HOME/tag") == "$new" && "$(marker)" == newer-chart ]]
forward
bash "$work/newer/$suite" health
browser signin
browser apps
bash "$work/newer/$suite" status >/dev/null
[[ "$(sed -n '1p;3p' "$FP_HOME/state/workload-mail")" == "$mail_fence" ]]
[[ "$(jq -er .version.manifest.digest "$FP_HOME/runtime/operator/source-entries/calendar.json")" == "$calendar_digest" ]]
grep -q '^    contacts -> ' "$work/update.out"
grep -q '^    calendar -> ' "$work/update.out"
[[ $(grep -c '^    [a-z]* -> ' "$work/update.out") == 2 ]]
browser replaced calendar
browser verify
pass "update to $new applied its chart and kept the account and data, and every application opens"
started=$(date +%s)
bash "$work/newer/$suite" rollback | tee "$work/rollback.out"
measure "Helm rollback $new -> $old: $(( $(date +%s) - started )) s"
[[ $(cat "$FP_HOME/tag") == "$old" && -z "$(marker)" ]]
forward
bash "$suite" health
browser signin
browser verify
foreign_intact
pass "rollback restored $old with that revision's own chart and the account and data from before the update"

# PRD 0055: newly declared inputs and Contacts' access to import sources, on the chart.
data_intact() {
    forward
    bash "$1" health
    browser signin
    browser verify
    foreign_intact
}
# shellcheck source=tools/installer/tests/contacts-migration-update.sh
source tools/installer/tests/contacts-migration-update.sh
contacts_migration_update "$suite"

bash "$suite" backup "$work/backup"
[[ $(stat -c %a "$work/backup") == 700 ]]
for file in "$work"/backup/*; do [[ $(stat -c %a "$file") == 600 ]]; done
pass 'the Helm installation backed up to a 0700 directory of 0600 files'
jq -e --arg mail "fp-generated-$(scope_hash org.fuzzypeanut.mail)" --arg ledger "fp-generated-$(scope_hash net.example.ledger)" \
    'map(.name) | index($mail) != null and index($ledger) != null' "$work/backup/generated-secrets.json" >/dev/null
pass 'the backup carries the controller-generated Secrets of Mail and Ledger, which exist only in the cluster'

# PRD 0095 R-20: the administrator disables Contacts, which Calendar requires, before the update that replaces Contacts.
# On Kubernetes, enabling it afterwards also needs the new release's image in the node. Calendar has no new release here,
# so it stays enabled and serves again with Contacts; release-smoke.sh covers an update of both. The removal and restore
# below return to the backup above.
serving() {
    registry_sql "SELECT string_agg(plugin, ' ' ORDER BY plugin) FROM registry_serving_activation WHERE plugin LIKE 'org.fuzzypeanut.%'"
}
enabled() { registry_sql "SELECT string_agg(plugin, ' ' ORDER BY plugin) FROM registry_approval WHERE plugin LIKE 'org.fuzzypeanut.%'"; }
others='org.fuzzypeanut.documents org.fuzzypeanut.files org.fuzzypeanut.mail org.fuzzypeanut.presentations org.fuzzypeanut.spreadsheets'
earlier_contacts=$(jq -er .version.manifest.digest "$FP_HOME/runtime/operator/source-entries/contacts.json")
browser disable contacts
bash "$work/newer/$suite" update 2>&1 | tee "$work/disabled.out"
[[ $(cat "$FP_HOME/tag") == "$new" ]]
grep -q 'contacts stays disabled' "$work/disabled.out"
[[ "$(enabled)" == "org.fuzzypeanut.calendar $others" && "$(serving)" == "$others" ]] ||
    { printf 'After the update, enabled: %s; serving: %s\n' "$(enabled)" "$(serving)" >&2; exit 1; }
forward
browser signin
browser enable contacts
for app in contacts calendar; do
    package=$(jq -er .version.version "$FP_HOME/runtime/operator/source-entries/$app.json")
    [[ "$(registry_sql "SELECT c.manifest->>'version' FROM registry_active a JOIN registry_candidate c ON c.digest=a.candidate AND c.architecture=a.architecture
        WHERE a.organization='household' AND a.plugin='org.fuzzypeanut.$app'")" == "$package" ]] ||
        { echo "$app does not run $package, the version of $new" >&2; exit 1; }
done
[[ "$(jq -er .version.manifest.digest "$FP_HOME/runtime/operator/source-entries/contacts.json")" != "$earlier_contacts" ]]
workloads_running 'after enabling Contacts at the new release'
[[ "$(serving)" == "org.fuzzypeanut.calendar org.fuzzypeanut.contacts $others" ]] ||
    { echo "After enabling Contacts, serving: $(serving)" >&2; exit 1; }
bash "$work/newer/$suite" health
bash "$work/newer/$suite" status | tee "$work/status-enabled.out"
for app in contacts calendar; do grep -Eq "^$app +1/1 ready$" "$work/status-enabled.out"; done
browser apps
browser verify
foreign_intact
pass "PRD 0095 A-17 (helm): with Contacts disabled, the update to $new succeeded and did not switch it on; the administrator then enabled its new release in the Shell, and Calendar, which requires it, served again, both with their data"
bash "$work/newer/$suite" rollback
[[ $(cat "$FP_HOME/tag") == "$old" ]]
[[ "$(registry_sql "SELECT count(*) FROM registry_approval WHERE plugin='org.fuzzypeanut.contacts'")" == 0 ]] ||
    { echo 'The rollback enabled Contacts.' >&2; exit 1; }
pass "PRD 0095 A-17 (helm): rollback to $old left Contacts disabled"

postgres_evidence 'before remove'
bash "$suite" remove --delete-data | tee "$work/remove.out"
[[ ! -e "$FP_HOME" ]]
if kubectl get namespace fuzzypeanut-system >/dev/null 2>&1; then echo 'fuzzypeanut-system was kept.' >&2; exit 1; fi
foreign_intact
[[ -z "$(kubectl -n fp-workloads get deployments,services,networkpolicies,secrets -l fuzzypeanut.io/installation -o name)" ]]
grep -q 'Kept namespace fp-workloads' "$work/remove.out"
pass 'remove --delete-data deleted the release, its volumes, its objects and its own namespace, and kept fp-workloads with the foreign Deployment and Service'
install -d -m 0700 "$FP_HOME"
bash "$suite" restore "$work/backup" --replace-data
workloads_running 'after restore'
forward
bash "$suite" health
browser signin
browser apps
browser verify
foreign_intact
pass 'restore from the backup recovered the account and data on a cluster without the installation'

# Operator recovery of the first administrator after losing every browser-held factor (AR-3), on Helm. Audit, Identity
# and both fp_auth instances are stopped while recover-administrator runs, so its metadata-only events must persist in
# the services' outboxes and reach Audit only after they restart (AR-5).
recovery_services=(audit identity fp-auth admin-auth)
kubectl -n fuzzypeanut-system scale deployment "${recovery_services[@]}" --replicas=0 >/dev/null
selector="app.kubernetes.io/name in ($(IFS=,; echo "${recovery_services[*]}"))"
for _ in $(seq 1 180); do [[ -z "$(kubectl -n fuzzypeanut-system get pods -l "$selector" -o name)" ]] && break; sleep 1; done
[[ -z "$(kubectl -n fuzzypeanut-system get pods -l "$selector" -o name)" ]]
bash "$suite" recover-administrator | tee "$work/recover.out"
grep -q 'The first administrator is contained' "$work/recover.out"
kubectl -n fuzzypeanut-system scale deployment "${recovery_services[@]}" --replicas=1 >/dev/null
for service in "${recovery_services[@]}"; do
    kubectl -n fuzzypeanut-system rollout status "deployment/$service" --timeout=300s >/dev/null
done
bash "$suite" health
install -m 0600 "$FP_HOME/runtime/credentials/enrollment-invitation" "$work/enrollment-invitation"
browser recover
browser apps
browser verify
# PRD 0042 and issue #115: disabling Calendar and Mail withdraws their actions from an open Contacts tab, and
# re-enabling them in Manage plugins brings the actions back to it (CA-2) and the applications back with their data.
# It needs the re-enrolled administrator, so it runs before the recovery reruns (which contain the administrator
# again). Only the two providers' Pods may be replaced; the Shell Pod and the Contacts Pod and activation must stay as
# they were.
pods() {
    kubectl -n "$1" get pods --field-selector=status.phase=Running -o json |
        jq -r --arg prefix "$2" '.items[] | select(.metadata.name | startswith($prefix)) | "\(.metadata.uid) \(.status.startTime)"' | sort
}
contacts_activation="SELECT request_id, activated_at FROM registry_runtime_activation WHERE organization='household' AND plugin='org.fuzzypeanut.contacts'"
# The Contacts workload Pod, of the Deployment suite.sh's workload_host names from its current request and fence.
contacts_workload() {
    local request fence
    IFS='|' read -r request fence < <(registry_sql "SELECT f.request_id, f.nonce FROM registry_runtime_activation r
        JOIN registry_execution_fence f USING (organization, request_id)
        WHERE r.organization='household' AND r.plugin='org.fuzzypeanut.contacts'")
    pods fp-workloads "fp-$(printf '%s' "$(printf '%s' "household/$request/$fence" | sha256sum | cut -c1-32)/api" | sha256sum | cut -c1-32)-"
}
platform_state() { echo "$(pods fuzzypeanut-system app-)|$(registry_sql "$contacts_activation")|$(contacts_workload)"; }
# CA-2: each action reached the open tab within 5 s of its provider's activation, as the Registry recorded it.
reenable_timing() {
    local plugin label appeared activated
    for entry in 'org.fuzzypeanut.calendar Create meeting' 'org.fuzzypeanut.mail Compose email'; do
        read -r plugin label <<<"$entry"
        appeared=$(jq -er --arg plugin "$plugin" '.[$plugin]' "$work/reenable.json")
        activated=$(registry_sql "SELECT (extract(epoch FROM activated_at) * 1000)::bigint FROM registry_runtime_activation
            WHERE organization='household' AND plugin='$plugin'")
        measure "$label appeared in the open Contacts tab $((appeared - activated)) ms after the re-enabled $plugin was activated"
        (( appeared - activated <= 5000 )) || { echo "$label appeared $((appeared - activated)) ms after activation" >&2; exit 1; }
    done
}
workloads_before=$(pods fp-workloads '')
platform_before=$(platform_state)
[[ -n "$(pods fuzzypeanut-system app-)" && "$platform_before" != *'||'* && "$platform_before" != *'|' ]] ||
    { echo "Incomplete platform state: $platform_before" >&2; exit 1; }
browser actions_withdraw || {
    registry_sql "SELECT plugin, request_id, activated_at FROM registry_runtime_activation WHERE organization='household' ORDER BY plugin" >&2
    registry_sql "SELECT recorded_at, operator, action, subject FROM registry_journal ORDER BY id DESC LIMIT 40" >&2
    exit 1
}
[[ "$(platform_state)" == "$platform_before" ]] ||
    { echo 'The Shell Pod, the Contacts Pod or its activation changed' >&2; exit 1; }
reenable_timing
# The controller removes the disabled workloads and starts the re-enabled ones.
for _ in $(seq 1 120); do
    gone=$(comm -23 <(echo "$workloads_before") <(pods fp-workloads ''))
    added=$(comm -13 <(echo "$workloads_before") <(pods fp-workloads ''))
    [[ $(wc -l <<<"$gone") == 2 && $(wc -l <<<"$added") == 2 ]] && break
    sleep 1
done
[[ $(wc -l <<<"$gone") == 2 && $(wc -l <<<"$added") == 2 ]] ||
    { printf 'Workload Pods changed beyond Calendar and Mail: gone %s, added %s\n' "$gone" "$added" >&2; exit 1; }
pass 'disabling and re-enabling Calendar and Mail replaced exactly their two workload Pods; every other Pod, the Shell Pod and the Contacts Pod and activation were unchanged'
workloads_running 'after re-enabling Calendar and Mail'
# Issue #129: the installer follows Calendar and Mail to the workloads their re-enablement started. status reports
# them running, and start reconciles them with no warning about the fences recorded at install time.
bash "$suite" status | tee "$work/status-reenabled.out"
for app in calendar mail; do
    grep -Eq "^$app +1/1 ready$" "$work/status-reenabled.out" ||
        { echo "suite.sh status does not report the re-enabled $app running" >&2; exit 1; }
done
bash "$suite" start 2>&1 | tee "$work/start-reenabled.out"
if grep -q Warning "$work/start-reenabled.out"; then echo 'start warned after the re-enablement' >&2; exit 1; fi
workloads_running 'after start following the re-enablement'
pass 'after re-enabling Calendar and Mail, suite.sh status reports both running and suite.sh start reconciles every application with no warning'
# start restarted the platform's Deployments, so the Shells are forwarded again.
forward
# Issue #124: Ledger reinstalls from Available plugins after a retained uninstall and after a purge (reinstall.sh).
# The Registry's operator CLI runs as suite.sh's operator does: a one-off Pod of the Registry's own spec with the
# operator Secret, which completes before its output is read.
registry_catalog_manifest() {
    local pod=$1 input=$2
    shift 2
    kubectl -n fuzzypeanut-system get deployment registry -o json | jq -c --arg pod "$pod" --arg input "$input" '
        {apiVersion: "v1", kind: "Pod", metadata: {name: $pod, labels: {"app.kubernetes.io/name": "operator",
            "app.kubernetes.io/part-of": "fuzzypeanut"}}, spec: (.spec.template.spec
        | .containers[0] |= (del(.readinessProbe, .livenessProbe, .startupProbe, .ports)
            | .args = ["catalog"] + $ARGS.positional
            | .env = ([.env[]? | select(.name != "FP_DATABASE_URL_FILE")]
                + [{name: "FP_DATABASE_URL_FILE", value: "/bootstrap/registry-url"}])
            | .volumeMounts += [{name: "bootstrap", mountPath: "/bootstrap", readOnly: true}]
                + if $input == "" then [] else [{name: "input", mountPath: "/input", readOnly: true}] end)
        | .volumes += [{name: "bootstrap", secret: {secretName: "operator-runtime", defaultMode: 288}}]
            + if $input == "" then [] else [{name: "input", secret: {secretName: $pod, defaultMode: 288}}] end
        | del(.serviceAccountName) | .automountServiceAccountToken = false | .restartPolicy = "Never")}' --args -- "$@"
}

# Base64url public keys can start with a dash. Without an option terminator,
# jq treats -V as a version request and kubectl receives text instead of a Pod.
registry_catalog_manifest fp-test-render "" purge bind-owner household registration net.example.ledger ledger-retained -V |
    jq -e '.kind == "Pod" and .spec.containers[0].args[-1] == "-V"' >/dev/null

registry_catalog() {
    local pod phase input="" status=0
    pod="fp-test-op-$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')"
    if [[ "$1" == --input ]]; then
        input=$2
        shift 2
        kubectl -n fuzzypeanut-system create secret generic "$pod" --from-file=file="$input" >/dev/null
    fi
    registry_catalog_manifest "$pod" "$input" "$@" |
        kubectl -n fuzzypeanut-system create -f - >/dev/null
    for _ in $(seq 1 180); do
        phase=$(kubectl -n fuzzypeanut-system get pod "$pod" -o jsonpath='{.status.phase}')
        [[ "$phase" == Succeeded || "$phase" == Failed ]] && break
        sleep 1
    done
    kubectl -n fuzzypeanut-system logs "$pod" || status=1
    kubectl -n fuzzypeanut-system delete pod "$pod" --wait=false >/dev/null 2>&1 || true
    [[ -z "$input" ]] || kubectl -n fuzzypeanut-system delete secret "$pod" >/dev/null 2>&1 || true
    [[ "$phase" == Succeeded ]] || { echo "Registry operator Pod ended: ${phase:-not started}" >&2; return 1; }
    return "$status"
}
postgres_sql() {
    kubectl -n fuzzypeanut-system exec statefulset/postgres -- sh -c \
        'PGPASSWORD="$(cat /run/fp/admin-password)" psql -U postgres -d "$0" -v ON_ERROR_STOP=1 -Atc "$1"' "$1" "$2"
}
source tools/installer/tests/reinstall.sh
bash "$suite" recover-administrator >/dev/null
bash "$suite" recover-administrator >/dev/null
foreign_intact
pass 'on Helm, recover-administrator contained the administrator while Audit, Identity and fp_auth were stopped; re-enrollment restored the same account with its data, the events reached Audit after restart, and reruns are safe'
echo 'PASS complete-suite Helm qualification on Restricted K3s' | tee -a "$results"
