#!/usr/bin/env bash
# Sourced only by the disposable browser runner.
run_k3s_admin() {
    local cluster=rancher/k3s@sha256:2074403abe1bded11ef3dde09d457e13be8e0b64c218b1c4f8269b4565cfbc65
    local helm=alpine/helm@sha256:a3b9d617c0c30a6c488cebb429c4ba83995a26dc2184599af5fd408a361b2e67
    local ip digest loader="fp-fixture-python:$project" loader_digest
    k3s="$project-k3s"
    kube() { docker exec -i "$k3s" kubectl "$@"; }
    # FP_TEST_K3S_SUBNET: an explicit subnet for a host whose Docker address pools are exhausted.
    docker network create ${FP_TEST_K3S_SUBNET:+--subnet "$FP_TEST_K3S_SUBNET"} "$k3s" >/dev/null
    docker run -d --privileged --restart on-failure:3 --name "$k3s" --network "$k3s" "$cluster" server \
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
    docker update --restart=no "$k3s" >/dev/null # A crash after the start must fail the test.
    echo "K3s restarts during the start: $(docker inspect --format '{{.RestartCount}}' "$k3s")"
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
    # The provider cases run the OIDC adapters in the cluster (k3s_oidc_adapters), so the fixture serves neither port.
    local adapters=0 fixture_adapters='
    - {name: federation, port: 8449}
    - {name: provider, port: 8451}' adapter_egress=
    if [[ "${FP_TEST_ADMIN_K3S:-0}" == 1 && "${FP_TEST_PROVIDER_POLICY:-0}" == 1 ]]; then
        adapters=1 fixture_adapters=
        adapter_egress='
  - to: [{podSelector: {matchLabels: {fp-test/role: oidc-adapter}}}]
    ports: [{protocol: TCP, port: 8449}, {protocol: TCP, port: 8451}]'
    fi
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
    - {name: application, port: 8448}$fixture_adapters
endpoints: [{addresses: ["$ip"]}]
YAML
    if [[ $adapters == 1 ]]; then k3s_oidc_adapters "$ip"; fi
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
    ports: [{protocol: UDP, port: 53}, {protocol: TCP, port: 53}]$adapter_egress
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
    # The forward and the browser have a network of their own, not that of K3s. Interfaces and addresses change there, and
    # Chromium then breaks off its open requests (ERR_NETWORK_CHANGED): in 14 of 240 tries the first page stayed without
    # its sign-in form, in none of 120 this way. Three seconds without a change before the browser did not help.
    ip=$(docker inspect --format "{{(index .NetworkSettings.Networks \"$k3s\").IPAddress}}" "$k3s")
    forward="$k3s-forward"
    docker create --name "$forward" --network "$k3s" -v "$root/kubeconfig:/kubeconfig:ro" --entrypoint kubectl "$cluster" \
        --kubeconfig /kubeconfig --server "https://$ip:6443" -n fp-shell port-forward service/fp-admin 8446:8443 >/dev/null
    docker network connect "${project}_postgres" "$forward"
    docker start "$forward" >/dev/null
    for _ in $(seq 1 30); do
        docker logs "$forward" 2>&1 | grep -q 'Forwarding from 127.0.0.1' && break
        sleep 1
    done
    docker logs "$forward" 2>&1 | grep 'Forwarding from 127.0.0.1' || { docker logs "$forward" >&2; return 1; }
    browser_network="container:$forward"
}
# After a failed browser: what the way to the Gateway and the Gateway itself reported.
k3s_browser_records() {
    echo '== port-forward' >&2; docker logs "$forward" >&2 || true
    echo '== Gateway' >&2; timeout 20 docker exec "$k3s" kubectl -n fp-shell logs deployment/fp-admin --timestamps --tail=100 >&2 || true
}
# PRD 0019 on Kubernetes: every OIDC adapter the fixture exported runs as a Restricted Pod from the adapter image, in
# place of the fixture's own process. Like the suite chart's adapters it reads its Secret at /run/fp and reaches only
# Identity, PostgreSQL and its approved provider address. It answers under the name fp-client, which its certificate
# carries, through an EndpointSlice of its own.
k3s_oidc_adapters() {
    local fixture=$1 name port port_name pod_ip digest postgres_ip
    docker save "$oidc" | docker exec -i "$k3s" ctr -n k8s.io images import - >/dev/null
    digest=$(docker exec "$k3s" ctr -n k8s.io images list "name==docker.io/library/$oidc" | awk 'NR==2 {print $3}')
    [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]]
    docker exec "$k3s" ctr -n k8s.io images tag "docker.io/library/$oidc" "docker.io/library/fp-oidc-wrapper@$digest" >/dev/null
    postgres_ip=$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$(compose ps -q postgres)")
    for name in primary secondary; do
        docker run --rm --network none --user 999:999 -v "$root/ready:/ready:ro" --entrypoint test "$postgres" \
            -d "/ready/k3s-oidc/$name" || continue
        port=8449 port_name=federation
        if [[ $name == secondary ]]; then port=8451 port_name=provider; fi
        docker exec "$k3s" mkdir -p "/tmp/oidc-$name"
        docker run --rm --network none --user 999:999 -v "$root/ready:/ready:ro" --entrypoint tar "$postgres" \
            -C "/ready/k3s-oidc/$name" -cf - . | docker exec -i "$k3s" tar -xf - -C "/tmp/oidc-$name"
        kube -n fp-shell create configmap "oidc-$name" --from-env-file="/tmp/oidc-$name/adapter.env"
        docker exec "$k3s" rm "/tmp/oidc-$name/adapter.env"
        kube -n fp-shell create secret generic "oidc-$name" --from-file="/tmp/oidc-$name"
        docker exec "$k3s" rm -rf "/tmp/oidc-$name"
        kube -n fp-shell apply -f - <<YAML
apiVersion: apps/v1
kind: Deployment
metadata: {name: oidc-$name}
spec:
  replicas: 1
  selector: {matchLabels: {fp-test/adapter: $name}}
  template:
    metadata: {labels: {fp-test/adapter: $name, fp-test/role: oidc-adapter}}
    spec:
      automountServiceAccountToken: false
      hostAliases: [{ip: "$postgres_ip", hostnames: [postgres]}]
      securityContext: {runAsNonRoot: true, runAsUser: 999, runAsGroup: 999, fsGroup: 999, seccompProfile: {type: RuntimeDefault}}
      containers:
        - name: adapter
          image: docker.io/library/fp-oidc-wrapper@$digest
          imagePullPolicy: Never
          envFrom: [{configMapRef: {name: oidc-$name}}]
          ports: [{containerPort: $port}]
          readinessProbe: {tcpSocket: {port: $port}, periodSeconds: 2}
          securityContext: {allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: {drop: [ALL]}}
          volumeMounts: [{name: runtime, mountPath: /run/fp, readOnly: true}]
      volumes: [{name: runtime, secret: {secretName: oidc-$name, defaultMode: 0440}}]
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: oidc-$name}
spec:
  podSelector: {matchLabels: {fp-test/adapter: $name}}
  policyTypes: [Ingress, Egress]
  ingress: [{from: [{podSelector: {matchLabels: {app.kubernetes.io/name: fuzzypeanut-shell}}}], ports: [{protocol: TCP, port: $port}]}]
  egress:
    - {to: [{ipBlock: {cidr: "$fixture/32"}}], ports: [{protocol: TCP, port: 8444}]}
    - {to: [{ipBlock: {cidr: "$postgres_ip/32"}}], ports: [{protocol: TCP, port: 5432}]}
    - {to: [{ipBlock: {cidr: "$dex_address/32"}}], ports: [{protocol: TCP, port: 5556}]}
    - to: [{namespaceSelector: {matchLabels: {kubernetes.io/metadata.name: kube-system}}, podSelector: {matchLabels: {k8s-app: kube-dns}}}]
      ports: [{protocol: UDP, port: 53}, {protocol: TCP, port: 53}]
YAML
        kube -n fp-shell rollout status "deployment/oidc-$name" --timeout=120s ||
            { kube -n fp-shell logs "deployment/oidc-$name" >&2 || true; return 1; }
        pod_ip=$(kube -n fp-shell get pods -l "fp-test/adapter=$name" -o 'jsonpath={.items[0].status.podIP}')
        kube -n fp-shell apply -f - <<YAML
apiVersion: discovery.k8s.io/v1
kind: EndpointSlice
metadata: {name: fp-client-oidc-$name, labels: {kubernetes.io/service-name: fp-client}}
addressType: IPv4
ports: [{name: $port_name, port: $port}]
endpoints: [{addresses: ["$pod_ip"]}]
YAML
        echo "PASS OIDC adapter $name runs as a Restricted Pod on K3s"
    done
}
