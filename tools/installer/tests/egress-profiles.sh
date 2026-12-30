#!/usr/bin/env bash
# Every egress profile policy the suite chart can render passes the real admission policy (connected-admission.yaml), on
# a disposable cluster API without a Helm installation. A profile the policy refuses would only fail when an operator
# switches it on.
set -euo pipefail
cd "$(dirname "$0")/../../.."
k3s_image=rancher/k3s@sha256:2074403abe1bded11ef3dde09d457e13be8e0b64c218b1c4f8269b4565cfbc65
helm_image=alpine/helm@sha256:a3b9d617c0c30a6c488cebb429c4ba83995a26dc2184599af5fd408a361b2e67
name=fp-egress-profiles-$$
work=$(mktemp -d)
trap 'docker rm -fv "$name" >/dev/null 2>&1 || true; rm -rf "$work"' EXIT
kubectl() { docker exec -i "$name" kubectl "$@"; }

docker run --rm --network none --user "$(id -u):$(id -g)" --tmpfs /tmp:rw,mode=1777 -e HOME=/tmp \
    -v "$PWD/components/deploy/helm/suite:/chart:ro" "$helm_image" template fuzzypeanut /chart \
    --namespace fuzzypeanut-system --set tag=fixture --set installation=fixture \
    --set mailPublicHosts=true --set-json 'mailPrivateServers=[{"cidr":"10.0.0.8/32","ports":[993]}]' \
    --set filesExternalStorage.enabled=true --set-json 'filesExternalStorage.privateCidrs=["10.0.0.0/24"]' \
    --set-json 'calendarSubscriptions=[{"cidr":"192.88.99.10/32","ports":[8443]}]' \
    --set contactsMigration.enabled=true --set-json 'contactsMigration.pinned=[{"cidr":"10.0.0.9/32","ports":[8443]}]' \
    --set-json 'modelServers={"public":true,"servers":[{"cidrs":["10.0.0.10/32"],"port":11434}]}' |
    awk 'BEGIN {RS="(^|\n)---\n"} /kind: NetworkPolicy/ && /\n  name: fp-egress-profile-/ {print "---"; print}' >"$work/profiles.yaml"
for profile in mail-destinations files-external-storage calendar-subscriptions contacts-migration model-servers; do
    grep -qx "  name: fp-egress-profile-$profile" "$work/profiles.yaml" ||
        { echo "the chart did not render the $profile profile" >&2; exit 1; }
done
# The same policy with a destination by selector, which must be refused. This shows that the admission policy is active.
printf '%s\n' 'apiVersion: networking.k8s.io/v1' 'kind: NetworkPolicy' \
    'metadata: {name: fp-egress-profile-refused, namespace: fp-workloads}' 'spec:' \
    '  podSelector: {matchLabels: {egress.fuzzypeanut.io/refused: approved}}' '  policyTypes: [Egress]' \
    '  egress: [{to: [{namespaceSelector: {}}], ports: [{protocol: TCP, port: 443}]}]' >"$work/refused.yaml"

docker run -d --privileged --name "$name" --tmpfs /run --tmpfs /var/run "$k3s_image" server \
    --disable traefik --disable metrics-server --disable servicelb >/dev/null
for ((attempt = 0; attempt < 90; attempt++)); do
    if kubectl get namespace default >/dev/null 2>&1; then break; fi
    sleep 1
done
kubectl create namespace fp-workloads >/dev/null
kubectl label namespace fp-workloads fuzzypeanut.io/connected-workloads=true >/dev/null
kubectl apply -f - <components/deployment-controller/kubernetes/connected-admission.yaml >/dev/null
# A new admission policy takes effect a moment after it is stored. Only its own message counts: another failure of the
# request, such as one without any text while the policy is loaded, says nothing about the policy.
refused=
for ((attempt = 0; attempt < 60; attempt++)); do
    if ! kubectl apply --dry-run=server -f - <"$work/refused.yaml" >/dev/null 2>"$work/refused.err" &&
        grep -q 'An egress profile policy selects only its profile label' "$work/refused.err"; then refused=1; break; fi
    sleep 1
done
[[ -n "$refused" ]] ||
    { cat "$work/refused.err" >&2; echo 'the admission policy did not refuse a selector destination' >&2; exit 1; }
kubectl apply --dry-run=server -f - <"$work/profiles.yaml"
echo 'PASS the admission policy accepts every egress profile the chart renders and refuses a selector destination'
