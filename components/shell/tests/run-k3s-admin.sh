#!/usr/bin/env bash
# Sourced only by the disposable browser runner.
run_k3s_admin() {
    local cluster=rancher/k3s@sha256:2074403abe1bded11ef3dde09d457e13be8e0b64c218b1c4f8269b4565cfbc65
    local helm=alpine/helm@sha256:a3b9d617c0c30a6c488cebb429c4ba83995a26dc2184599af5fd408a361b2e67
    local ip digest loader="fp-fixture-python:$project" loader_digest
    k3s="$project-k3s"
    kube() { docker exec -i "$k3s" kubectl "$@"; }
    docker network create "$k3s" >/dev/null
    docker run -d --privileged --name "$k3s" --network "$k3s" "$cluster" server \
        --disable traefik --disable servicelb --disable metrics-server >/dev/null
    local node=
    for _ in $(seq 1 120); do
        node=$(kube get nodes -o name 2>/dev/null || true)
        [[ -n "$node" ]] && break
        sleep 1
    done
    [[ -n "$node" ]] || { docker logs "$k3s" >&2; return 1; }
    kube wait --for=condition=Ready "$node" --timeout=120s
    for _ in $(seq 1 90); do
        kube -n kube-system get deployment coredns -o name >/dev/null 2>&1 && break
        sleep 1
    done
    kube -n kube-system rollout status deployment/coredns --timeout=120s
    docker network connect "${project}_postgres" "$k3s"
    kube create namespace fp-shell
    kube label namespace fp-shell pod-security.kubernetes.io/enforce=restricted
    docker save "$shell_image" | docker exec -i "$k3s" ctr -n k8s.io images import - >/dev/null
    if [[ "${FP_TEST_WORKSPACE_K3S:-0}" == 1 ]]; then
        docker tag "$python" "$loader"
        if ! docker save "$loader" | docker exec -i "$k3s" ctr -n k8s.io images import - >/dev/null; then
            docker image rm "$loader" >/dev/null
            return 1
        fi
        docker image rm "$loader" >/dev/null
        loader_digest=$(docker exec "$k3s" ctr -n k8s.io images list "name==docker.io/library/$loader" | awk 'NR==2 {print $3}')
        [[ "$loader_digest" =~ ^sha256:[0-9a-f]{64}$ ]]
        docker exec "$k3s" ctr -n k8s.io images tag "docker.io/library/$loader" "docker.io/library/fp-fixture-python@$loader_digest"
    fi
    digest=$(docker exec "$k3s" ctr -n k8s.io images list "name==docker.io/library/$shell_image" | awk 'NR==2 {print $3}')
    [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]]
    docker exec "$k3s" ctr -n k8s.io images tag "docker.io/library/$shell_image" "docker.io/library/fp-shell@$digest"
    docker exec "$k3s" mkdir /tmp/fp-credentials
    docker run --rm --network none --user 999:999 -v "$root/ready:/ready:ro" --entrypoint tar "$postgres" \
        -C /ready/k3s -cf - . | docker exec -i "$k3s" tar -xf - -C /tmp/fp-credentials
    kube -n fp-shell create secret generic admin-runtime --from-file=/tmp/fp-credentials
    docker exec "$k3s" rm -rf /tmp/fp-credentials
    ip=$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$service")
    kube -n fp-shell apply -f - <<YAML
apiVersion: v1
kind: PersistentVolumeClaim
metadata: {name: frontend}
spec:
  accessModes: [ReadWriteOnce]
  resources: {requests: {storage: 1Mi}}
---
apiVersion: v1
kind: Service
metadata: {name: fp-client}
spec:
  ports:
    - {name: native-auth, port: 8443}
    - {name: identity, port: 8444}
    - {name: policy, port: 8445}
    - {name: registry, port: 8447}
    - {name: audit, port: 8450}
    - {name: application, port: 8448}
    - {name: federation, port: 8449}
    - {name: provider, port: 8451}
---
apiVersion: discovery.k8s.io/v1
kind: EndpointSlice
metadata:
  name: fp-client-fixture
  labels: {kubernetes.io/service-name: fp-client}
addressType: IPv4
ports:
    - {name: native-auth, port: 8443}
    - {name: identity, port: 8444}
    - {name: policy, port: 8445}
    - {name: registry, port: 8447}
    - {name: audit, port: 8450}
    - {name: application, port: 8448}
    - {name: federation, port: 8449}
    - {name: provider, port: 8451}
endpoints: [{addresses: ["$ip"]}]
YAML
    cat >"$root/admin-values.yaml" <<YAML
image: docker.io/library/fp-shell@$digest
runtimeSecret: admin-runtime
frontendArtifactsClaim: frontend
egress:
  - to: [{ipBlock: {cidr: "$ip/32"}}]
    ports:
      - {protocol: TCP, port: 8443}
      - {protocol: TCP, port: 8444}
      - {protocol: TCP, port: 8445}
      - {protocol: TCP, port: 8447}
      - {protocol: TCP, port: 8450}
      - {protocol: TCP, port: 8448}
      - {protocol: TCP, port: 8449}
      - {protocol: TCP, port: 8451}
  - to:
      - namespaceSelector: {matchLabels: {kubernetes.io/metadata.name: kube-system}}
        podSelector: {matchLabels: {k8s-app: kube-dns}}
    ports: [{protocol: UDP, port: 53}, {protocol: TCP, port: 53}]
YAML
    if [[ "${FP_TEST_WORKSPACE_K3S:-0}" == 1 ]]; then
        docker exec "$k3s" mkdir /tmp/fp-blobs
        docker run --rm --network none --user 999:999 -v "$root/ready:/ready:ro" --entrypoint tar "$postgres" \
            -C /ready/k3s-blobs -cf - . | docker exec -i "$k3s" tar -xf - -C /tmp/fp-blobs
        kube -n fp-shell create configmap frontend-fixture --from-file=/tmp/fp-blobs
        docker exec "$k3s" rm -rf /tmp/fp-blobs
        kube -n fp-shell apply -f - <<YAML
apiVersion: batch/v1
kind: Job
metadata: {name: stage-frontend-fixture}
spec:
  template:
    spec:
      restartPolicy: Never
      automountServiceAccountToken: false
      securityContext: {runAsNonRoot: true, runAsUser: 999, fsGroup: 999, seccompProfile: {type: RuntimeDefault}}
      containers:
        - name: loader
          image: docker.io/library/fp-fixture-python@$loader_digest
          imagePullPolicy: Never
          command: ["sh", "-ec", "cp /fixture/* /artifacts/"]
          securityContext: {allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: {drop: [ALL]}}
          volumeMounts:
            - {name: fixture, mountPath: /fixture, readOnly: true}
            - {name: artifacts, mountPath: /artifacts}
      volumes:
        - name: fixture
          configMap: {name: frontend-fixture}
        - name: artifacts
          persistentVolumeClaim: {claimName: frontend}
YAML
        kube -n fp-shell wait --for=condition=complete job/stage-frontend-fixture --timeout=90s
    fi
    docker exec "$k3s" cat /etc/rancher/k3s/k3s.yaml >"$root/kubeconfig"
    docker run --rm --network "container:$k3s" -v "$root:/fixture:ro" \
        -v "$PWD/components/deploy/helm/shell:/chart:ro" "$helm" install fp-admin /chart \
        -n fp-shell --kubeconfig /fixture/kubeconfig -f /fixture/admin-values.yaml --wait --timeout 120s
    docker exec -d "$k3s" sh -c 'kubectl -n fp-shell port-forward service/fp-admin 8446:8443 >/tmp/fp-admin-forward 2>&1'
    for _ in $(seq 1 30); do
        docker exec "$k3s" grep -q 'Forwarding from 127.0.0.1' /tmp/fp-admin-forward && break
        sleep 1
    done
    docker exec "$k3s" grep 'Forwarding from 127.0.0.1' /tmp/fp-admin-forward
    browser_network="container:$k3s"
}
