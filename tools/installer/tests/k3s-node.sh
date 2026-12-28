#!/usr/bin/env bash
# Starts a disposable single-node K3s in Docker (container NAME) with its Restricted-capable admission, kube-router
# NetworkPolicy enforcement and local-path volumes, its API published on loopback only, waits until it and CoreDNS are
# ready, and writes its kubeconfig to KUBECONFIG_FILE. FP_TEST_K3S_PORT is its loopback API port (default 6443).
# K3s sometimes exits on a hosted runner because the kubelet cannot set up its control groups yet. Every
# harness lets Docker start it again then, up to three times, but only until CoreDNS is ready: a later crash leaves the
# node stopped, so that it fails the test.
set -euo pipefail
node=${1:?Usage: k3s-node.sh NAME KUBECONFIG_FILE}
config=${2:?Usage: k3s-node.sh NAME KUBECONFIG_FILE}
port=${FP_TEST_K3S_PORT:-6443}
k3s_image=rancher/k3s@sha256:2074403abe1bded11ef3dde09d457e13be8e0b64c218b1c4f8269b4565cfbc65
docker run -d --privileged --restart on-failure:3 --name "$node" -p "127.0.0.1:$port:6443" "$k3s_image" \
    server --disable traefik --disable servicelb --disable metrics-server >/dev/null
for _ in $(seq 1 90); do docker exec "$node" kubectl get node -o name 2>/dev/null | grep -q '^node/' && break; sleep 2; done
docker exec "$node" kubectl wait --for=condition=Ready nodes --all --timeout=180s >/dev/null
docker exec "$node" cat /etc/rancher/k3s/k3s.yaml | sed "s|https://127.0.0.1:6443|https://127.0.0.1:$port|" >"$config"
chmod 0600 "$config"
export KUBECONFIG=$config
for _ in $(seq 1 90); do kubectl -n kube-system get deployment coredns -o name >/dev/null 2>&1 && break; sleep 2; done
kubectl -n kube-system rollout status deployment/coredns --timeout=180s >/dev/null
docker update --restart=no "$node" >/dev/null # A crash after the start must fail the test.
echo "K3s restarts during the start: $(docker inspect --format '{{.RestartCount}}' "$node")"
