#!/usr/bin/env bash
# Sourced only by the connected K3s readiness fixture.
prepare_kube_readiness_secret() {
    local principal=$1 hash=${1#fp.workload.}
    make_readiness_credentials "$principal" "fp-$workload_hash.fp-workloads.svc.cluster.local,DNS:fp-$workload_hash.fp-workloads.svc"
    docker run --rm --network none --user 999:999 -v "$root/workload-credentials/$principal:/credential:ro" \
        "$python" python -c 'import base64,json,sys; from pathlib import Path
print(json.dumps({"apiVersion":"v1","kind":"Secret","metadata":{"name":sys.argv[1],"namespace":"fp-workloads"},
 "data":{path.name:base64.b64encode(path.read_bytes()).decode() for path in Path("/credential").iterdir()}}))' \
        "fp-workload-${hash:0:48}" | kube create -f -
}

prepare_kube_activation_authority() {
    kube create namespace fuzzypeanut-system
    kube label namespace fuzzypeanut-system pod-security.kubernetes.io/enforce=restricted
    for entry in "client:$project-registry:8443" "identity:$project-identity:8444"; do
        local name container port addr
        IFS=: read -r name container port <<<"$entry"
        addr=$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$container")
        kube apply -f - <<MANIFEST
apiVersion: v1
kind: Service
metadata:
  name: $name
  namespace: fuzzypeanut-system
spec:
  ports:
  - port: $port
---
apiVersion: discovery.k8s.io/v1
kind: EndpointSlice
metadata:
  name: fixture-$name
  namespace: fuzzypeanut-system
  labels:
    kubernetes.io/service-name: $name
addressType: IPv4
ports:
- port: $port
  protocol: TCP
endpoints:
- addresses: ["$addr"]
MANIFEST
    done
    docker run --rm --network none --user 999:999 -v "$root/state:/state:ro" "$python" \
        python -c 'import base64,json; from pathlib import Path
print(json.dumps({"apiVersion":"v1","kind":"Secret","metadata":{"name":"activator","namespace":"fuzzypeanut-system"},
 "data":{name:base64.b64encode(Path("/state",name).read_bytes()).decode() for name in
 ("activator.key","controller.key","ca.crt","activator-client.pem")}}))' | kube create -f -
}

activate_kubernetes_readiness() {
    prepare_kube_activation_authority
    run_kube_activator
}

start_kube_activator() {
    local pod=$1 args=$2
    kube create -f - <<MANIFEST
apiVersion: v1
kind: Pod
metadata:
  name: $pod
  namespace: fuzzypeanut-system
  labels:
    fuzzypeanut.io/component: activator
spec:
  restartPolicy: Never
  automountServiceAccountToken: false
  securityContext:
    runAsNonRoot: true
    runAsUser: 999
    runAsGroup: 999
    seccompProfile: {type: RuntimeDefault}
  containers:
  - name: activator
    image: $controller
    imagePullPolicy: Never
    args: $args
    securityContext:
      allowPrivilegeEscalation: false
      readOnlyRootFilesystem: true
      capabilities: {drop: [ALL]}
    env:
    - {name: FP_WORKLOAD_NAMESPACE, value: fp-workloads}
    - {name: FP_REGISTRY_ORIGIN, value: https://client:8443}
    - {name: FP_REGISTRY_CA_FILE, value: /trust/ca.crt}
    - {name: FP_IDENTITY_ORIGIN, value: https://identity:8444}
    - {name: FP_IDENTITY_CA_FILE, value: /trust/ca.crt}
    - {name: FP_CONTROLLER_ISSUER, value: controller}
    - {name: FP_CONTROLLER_KEY_ID, value: key-1}
    - {name: FP_CONTROLLER_PRIVATE_KEY_FILE, value: /trust/controller.key}
    - {name: FP_ACTIVATION_ISSUER, value: activator}
    - {name: FP_ACTIVATION_KEY_ID, value: key-1}
    - {name: FP_ACTIVATION_PRIVATE_KEY_FILE, value: /trust/activator.key}
    - {name: FP_CONNECTED_PROBE_CA_FILE, value: /trust/ca.crt}
    - {name: FP_CONNECTED_PROBE_IDENTITY_FILE, value: /trust/activator-client.pem}
    volumeMounts:
    - {name: credentials, mountPath: /trust, readOnly: true}
  volumes:
  - name: credentials
    secret: {secretName: activator}
MANIFEST
}

run_kube_activator() {
    local pod="fixture-activator-${operation:-initial}"
    start_kube_activator "$pod" "[activate-connected, kubernetes, org-live3, ${operation:-live-operation}, $fence]"
    local phase
    for _ in $(seq 1 45); do
        phase=$(kube -n fuzzypeanut-system get pod "$pod" -o jsonpath='{.status.phase}')
        case "$phase" in Succeeded|Failed) break ;; esac
        sleep 1
    done
    kube -n fuzzypeanut-system logs "$pod" -c activator
    if [[ "$phase" != Succeeded ]]; then
        kube -n fp-workloads logs "deployment/fp-$workload_hash"
        return 1
    fi
    fixture activated kubernetes
}

verify_kubernetes_ingress() {
    prepare_ingress_authorities "https://fp-$workload_hash.fp-workloads.svc.cluster.local:8080"
    # Identity was restarted with the delegation key. Refresh the fixture's private endpoint.
    local name addr node_addr image_ref=fuzzypeanut-gateway:prd0003-secured
    local browser_env= browser_mount= browser_volume=
    if [[ "${FP_TEST_LIVE_BROWSER:-0}" == 1 || "${FP_TEST_LIVE_NATIVE_UNINSTALL:-0}" == 1 ]]; then
        image_ref=${FP_TEST_SHELL_IMAGE:-fuzzypeanut-shell:prd0004-profile-final}
    fi
    if [[ "${FP_TEST_LIVE_BROWSER:-0}" == 1 ]]; then
        local digest
        digest=$(cat "$root/state/frontend-blob")
        jq -n --arg digest "$digest" --rawfile module "$root/blobs/$digest" '
            {apiVersion:"v1",kind:"ConfigMap",metadata:{name:"browser-frontend",namespace:"fuzzypeanut-system"},
             immutable:true,data:{($digest):$module}}' | kube create -f -
        browser_env='    - {name: FP_FRONTEND_BLOBS, value: /artifacts}'
        browser_mount="    - {name: artifacts, mountPath: /artifacts/$digest, subPath: $digest, readOnly: true}"
        browser_volume='  - {name: artifacts, configMap: {name: browser-frontend}}'
    fi
    for name in identity authorization; do
        addr=$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$project-$name")
        local port=8444
        if [[ "$name" == authorization ]]; then port=8445; fi
        kube apply -f - <<MANIFEST
apiVersion: v1
kind: Service
metadata: {name: $name, namespace: fuzzypeanut-system}
spec:
  ports:
  - port: $port
---
apiVersion: discovery.k8s.io/v1
kind: EndpointSlice
metadata:
  name: fixture-$name
  namespace: fuzzypeanut-system
  labels: {kubernetes.io/service-name: $name}
addressType: IPv4
ports:
- {port: $port, protocol: TCP}
endpoints:
- addresses: ["$addr"]
MANIFEST
    done
    docker save "$image_ref" | docker exec -i "$node" ctr -n k8s.io images import - >/dev/null
    docker run --rm --network none --user 999:999 -v "$root/state:/state:ro" "$python" \
        python -c 'import base64,json; from pathlib import Path
files={"ca.crt":"ca.crt","ingress.json":"ingress.json","ingress-auth.der":"ingress-auth.der",
       "ingress-registry.der":"ingress-registry.der","activator-client.pem":"activator-client.pem",
       "tls.crt":"gateway-tls/tls.crt","tls.key":"gateway-tls/tls.key"}
if Path("/state/catalog-admin.der").exists():
    files["catalog-admin.der"]="catalog-admin.der"
print(json.dumps({"apiVersion":"v1","kind":"Secret","metadata":{"name":"gateway","namespace":"fuzzypeanut-system"},
 "data":{name:base64.b64encode(Path("/state",path).read_bytes()).decode() for name,path in files.items()}}))' | kube create -f -
    kube create -f - <<MANIFEST
apiVersion: v1
kind: Pod
metadata:
  name: fixture-gateway
  namespace: fuzzypeanut-system
  labels: {fuzzypeanut.io/component: gateway}
spec:
  automountServiceAccountToken: false
  securityContext:
    runAsNonRoot: true
    runAsUser: 999
    runAsGroup: 999
    seccompProfile: {type: RuntimeDefault}
  containers:
  - name: gateway
    image: $image_ref
    imagePullPolicy: Never
    securityContext:
      allowPrivilegeEscalation: false
      readOnlyRootFilesystem: true
      capabilities: {drop: [ALL]}
    env:
    - {name: FP_GATEWAY_CONFIG_FILE, value: /state/ingress.json}
    - {name: FP_GATEWAY_LISTEN, value: "0.0.0.0:8446"}
$browser_env
    volumeMounts:
    - {name: credentials, mountPath: /state, readOnly: true}
    - {name: credentials, mountPath: /run/fp, readOnly: true}
$browser_mount
  volumes:
  - name: credentials
    secret: {secretName: gateway}
$browser_volume
MANIFEST
    kube -n fuzzypeanut-system wait --for=condition=Ready pod/fixture-gateway --timeout=60s
    # The test client reaches the pod via a temporary port-forward bound only to the
    # disposable node's private fixture-network address. No host port is published.
    node_addr=$(docker inspect --format "{{(index .NetworkSettings.Networks \"${project}_postgres\").IPAddress}}" "$node")
    docker exec -d "$node" kubectl -n fuzzypeanut-system port-forward --address "$node_addr" pod/fixture-gateway 8446:8446
    fixture_network_options=(--add-host "gateway:$node_addr")
    if [[ "${FP_TEST_LIVE_NATIVE_UNINSTALL:-0}" != 1 ]]; then
        verify_live_browser_and_ingress
        fixture_network_options=()
    fi
}
