#!/usr/bin/env bash
# Complete-suite qualification of the Helm path (FP_TARGET=helm) on a disposable Restricted K3s node in Docker, on a
# hosted CI runner. Installs from this checkout, enrolls the administrator in Chromium through suite.sh forward, opens
# all seven applications, qualifies a second member, then verifies an idempotent rerun, stop and start, and backup,
# removal and restore with synthetic data. Destroys the node and installation it creates.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
export FP_HOME=${FP_HOME:?Set FP_HOME to a disposable directory}
evidence=${FP_EVIDENCE:-$FP_HOME-evidence}
browser_image=${FP_TEST_BROWSER_IMAGE:?Build components/shell/tests/Dockerfile and set FP_TEST_BROWSER_IMAGE}
suite=tools/installer/suite.sh
node=fp-ci-k3s
k3s_image=rancher/k3s@sha256:2074403abe1bded11ef3dde09d457e13be8e0b64c218b1c4f8269b4565cfbc65
mkdir -p "$evidence"
work=$(mktemp -d)
chmod 0755 "$work"
results="$evidence/qualification.txt"
pass() { printf 'PASS %s\n' "$*" | tee -a "$results"; }
measure() { printf 'MEASURE %s\n' "$*" | tee -a "$results"; }
browser() {
    docker run --rm --network host --shm-size 512m --user "$(id -u):$(id -g)" -e HOME=/tmp \
        --add-host fp-app.localhost:127.0.0.1 --add-host fp-admin.localhost:127.0.0.1 \
        -e FP_APP_ORIGIN=https://fp-app.localhost:8443 -e FP_ADMIN_ORIGIN=https://fp-admin.localhost:8444 \
        -e FP_ORGANIZATION=household -v "$work:/state" -v "$evidence:/evidence" \
        -v "$PWD/tools/installer/tests/suite-browser.mjs:/fixture-test/test.mjs:ro" --entrypoint node "$browser_image" \
        /fixture-test/test.mjs "$1" | tee -a "$results"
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
cleanup() {
    [[ -z "$forwarder" ]] || kill "$forwarder" 2>/dev/null || true
}
trap cleanup EXIT

# The disposable node: K3s with its Restricted-capable admission, kube-router NetworkPolicy enforcement and
# local-path volumes. Its API is published on loopback only.
docker run -d --privileged --name "$node" -p 127.0.0.1:6443:6443 "$k3s_image" \
    server --disable traefik --disable servicelb --disable metrics-server >/dev/null
for _ in $(seq 1 90); do docker exec "$node" kubectl get node -o name 2>/dev/null | grep -q '^node/' && break; sleep 2; done
docker exec "$node" kubectl wait --for=condition=Ready nodes --all --timeout=180s >/dev/null
docker exec "$node" cat /etc/rancher/k3s/k3s.yaml >"$work/kubeconfig"
chmod 0600 "$work/kubeconfig"
export KUBECONFIG=$work/kubeconfig FP_TARGET=helm FP_CTR="docker exec -i $node ctr"
for _ in $(seq 1 90); do kubectl -n kube-system get deployment coredns -o name >/dev/null 2>&1 && break; sleep 2; done
kubectl -n kube-system rollout status deployment/coredns --timeout=180s >/dev/null
kubectl version | tee -a "$results"

started=$(date +%s)
bash "$suite" install | tee "$work/install.out"
measure "Helm install on a clean K3s node: $(( $(date +%s) - started )) s"
grep -q 'installed with all seven applications' "$work/install.out"
pass 'Helm install completed without manual steps and printed the enrollment invitation'
bash "$suite" status | tee -a "$results"
[[ $(kubectl get namespace fuzzypeanut-system -o jsonpath='{.metadata.labels.pod-security\.kubernetes\.io/enforce}') == restricted ]]
[[ $(kubectl get namespace fp-workloads -o jsonpath='{.metadata.labels.pod-security\.kubernetes\.io/enforce}') == restricted ]]
[[ $(kubectl -n fp-workloads get deployments -o name | wc -l) == 7 ]]
agent=system:serviceaccount:fuzzypeanut-system:controller
[[ "$(kubectl --as="$agent" -n fp-workloads auth can-i get secrets || true)" == no ]]
[[ "$(kubectl --as="$agent" -n fuzzypeanut-system auth can-i get secrets || true)" == no ]]
[[ "$(kubectl --as="$agent" -n fp-workloads auth can-i update networkpolicies || true)" == no ]]
pass 'both namespaces enforce Restricted Pod Security, seven workloads run in fp-workloads, and the controller cannot read Secrets or change NetworkPolicies'

forward
bash "$suite" health
install -m 0600 "$FP_HOME/runtime/credentials/enrollment-invitation" "$work/enrollment-invitation"
browser enroll
browser apps
browser members
browser seed
browser verify

bash "$suite" install | tee "$work/rerun.out"
grep -q 'already installed' "$work/rerun.out"
pass 'rerunning install on a finished Helm installation changed nothing'

bash "$suite" stop
[[ -z $(kubectl -n fuzzypeanut-system get pods -l app.kubernetes.io/part-of=fuzzypeanut --field-selector=status.phase=Running -o name) ]]
bash "$suite" start
forward
bash "$suite" health
browser verify
pass 'stop and start on Kubernetes preserved the account, session and data'

bash "$suite" backup "$work/backup"
[[ $(stat -c %a "$work/backup") == 700 ]]
for file in "$work"/backup/*; do [[ $(stat -c %a "$file") == 600 ]]; done
pass 'the Helm installation backed up to a 0700 directory of 0600 files'
bash "$suite" remove --delete-data
[[ ! -e "$FP_HOME" ]]
! kubectl get namespace fuzzypeanut-system fp-workloads >/dev/null 2>&1
pass 'remove --delete-data deleted the release, both namespaces and their volumes'
install -d -m 0700 "$FP_HOME"
bash "$suite" restore "$work/backup" --replace-data
forward
bash "$suite" health
browser signin
browser apps
browser verify
pass 'restore from the backup recovered the account and data on an empty cluster'
echo 'PASS complete-suite Helm qualification on Restricted K3s' | tee -a "$results"
