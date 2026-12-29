#!/usr/bin/env bash
# Sourced by the isolated automatic lifecycle fixture with FP_TEST_K3S=1.
prepare_kubernetes() {
    node="$project-k3s"
    local cluster=rancher/k3s@sha256:2074403abe1bded11ef3dde09d457e13be8e0b64c218b1c4f8269b4565cfbc65
    docker network create "$node" >/dev/null
    docker run -d --privileged --restart on-failure:3 --name "$node" --network "$node" "$cluster" server \
        --disable traefik --disable servicelb --disable metrics-server >/dev/null
    for _ in $(seq 1 90); do
        if kube get node -o name 2>/dev/null | grep -q '^node/'; then break; fi
        if [[ "$(docker inspect --format '{{.State.Running}}' "$node")" != true ]]; then
            docker logs --tail 12 "$node" >&2
            return 1
        fi
        sleep 1
    done
    kube wait --for=condition=Ready nodes --all --timeout=120s
    for _ in $(seq 1 60); do
        if kube -n kube-system get deployment coredns -o name >/dev/null 2>&1; then break; fi
        sleep 1
    done
    kube -n kube-system rollout status deployment/coredns --timeout=120s
    docker update --restart=no "$node" >/dev/null # A crash after the start must fail the test.
    echo "K3s restarts during the start: $(docker inspect --format '{{.RestartCount}}' "$node")"
    docker network connect "${project}_postgres" "$node"
    if [[ "${enrollment:-0}" == 1 ]]; then
        kube_admission_policy "components/deployment-controller/kubernetes/$profile-admission.yaml" | kube apply -f -
    else
        kube apply -f - <"components/deployment-controller/kubernetes/$profile-admission.yaml"
    fi

    docker save "$controller" | docker exec -i "$node" ctr -n k8s.io images import -
    if [[ "${FP_TEST_LIVE_READINESS:-0}" == 1 ]]; then
        : "${FP_LIVE_IMAGE_TAG:?}"
        docker save "$FP_LIVE_IMAGE_TAG" | docker exec -i "$node" ctr -n k8s.io images import -
        docker exec "$node" ctr -n k8s.io images tag "docker.io/$FP_LIVE_IMAGE_TAG" "$image"
        if [[ "${FP_TEST_LIVE_RELEASE_CHANGE:-0}" == 1 || "${FP_TEST_LIVE_NATIVE_RELEASES:-0}" == 1 ]]; then
            : "${FP_LIVE_UPGRADE_IMAGE_TAG:?}"
            docker save "$FP_LIVE_UPGRADE_IMAGE_TAG" | docker exec -i "$node" ctr -n k8s.io images import -
            docker exec "$node" ctr -n k8s.io images tag "docker.io/$FP_LIVE_UPGRADE_IMAGE_TAG" "$(cat "$root/upgrade-image")"
        fi
    fi
    local registry_ip
    registry_ip=$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$project-registry")
    kube apply -f - <<MANIFEST
apiVersion: v1
kind: Namespace
metadata:
  name: fp-control
  labels:
    pod-security.kubernetes.io/enforce: restricted
---
apiVersion: v1
kind: Namespace
metadata:
  name: fp-workloads
  labels:
    pod-security.kubernetes.io/enforce: restricted
    fuzzypeanut.io/$profile-workloads: "true"
---
apiVersion: v1
kind: ServiceAccount
metadata:
  name: controller
  namespace: fp-control
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: executor
  namespace: fp-workloads
rules:
- apiGroups: [apps]
  resources: [deployments]
  verbs: [get, list, create, delete]
- apiGroups: [apps]
  resources: [replicasets]
  verbs: [get]
- apiGroups: [""]
  resources: [services]
  verbs: [get, list, create, delete]
- apiGroups: [""]
  resources: [pods]
  verbs: [list]
- apiGroups: [networking.k8s.io]
  resources: [networkpolicies]
  verbs: [get, list, create]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: executor
  namespace: fp-workloads
subjects:
- kind: ServiceAccount
  name: controller
  namespace: fp-control
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: executor
---
apiVersion: v1
kind: Service
metadata:
  name: client
  namespace: fp-control
spec:
  ports:
  - port: 8443
---
apiVersion: discovery.k8s.io/v1
kind: EndpointSlice
metadata:
  name: fixture-registry
  namespace: fp-control
  labels:
    kubernetes.io/service-name: client
addressType: IPv4
ports:
- port: 8443
  protocol: TCP
endpoints:
- addresses: ["$registry_ip"]
MANIFEST
    local actor=system:serviceaccount:fp-control:controller
    kube --as="$actor" -n fp-workloads auth can-i create deployments | grep -x yes
    if kube --as="$actor" -n fp-workloads create deployment disallowed --image=example.invalid/fixture:latest \
        >"$root/unapproved-workload" 2>&1; then return 1; fi
    grep "ValidatingAdmissionPolicy.*fp-$profile-workloads.*denied request" "$root/unapproved-workload"
    local secret_access
    secret_access=$(kube --as="$actor" -n fp-workloads auth can-i get secrets || true)
    test "$secret_access" = no
    echo 'PASS admission denied arbitrary workload and workload namespace RBAC denied secret reads'
    local files="$root/secrets/client"
    docker run --rm --network none --user 999:999 -v "$root/state:/state:ro" -v "$files:/trust:ro" "$python"         python -c 'import base64,json; from pathlib import Path; print(json.dumps({
        "apiVersion":"v1", "kind":"Secret", "metadata":{"name":"controller","namespace":"fp-control"},
        "data":{name:base64.b64encode(Path(path).read_bytes()).decode()
        for name,path in {"controller.key":"/state/controller.key","ca.crt":"/trust/ca.crt"}.items()}}))' |
        kube create -f - >/dev/null
}

kube() { docker exec -i "$node" kubectl "$@"; }

start_kubernetes_reconcile() {
    local pod=$1 command=${2:-reconcile-$profile}
    local args="[$command, kubernetes, org-live3, ${operation:-live-operation}, ${fence:-unset}]"
    if [[ "$command" == watch-native-installs ]]; then args="[watch-native-installs, kubernetes, org-live3]"; fi
    # PRD 0031 increment 3 (live_enrollment.sh): the reconciler holds the workload CA.
    local enrollment_env= enrollment_mount= enrollment_volume=
    if [[ "${enrollment:-0}" == 1 ]]; then
        enrollment_env=$(kube_enrollment_env)
        enrollment_mount='    - {name: enrollment, mountPath: /enrollment, readOnly: true}'
        enrollment_volume='  - {name: enrollment, secret: {secretName: enrollment}}'
    fi
    kube create -f - >/dev/null <<MANIFEST
apiVersion: v1
kind: Pod
metadata:
  name: $pod
  namespace: fp-control
spec:
  restartPolicy: Never
  serviceAccountName: controller
  securityContext:
    runAsNonRoot: true
    runAsUser: 999
    runAsGroup: 999
    seccompProfile:
      type: RuntimeDefault
  containers:
  - name: controller
    image: $controller
    imagePullPolicy: Never
    args: $args
    securityContext:
      allowPrivilegeEscalation: false
      readOnlyRootFilesystem: true
      capabilities:
        drop: [ALL]
    env:
    - {name: FP_WORKLOAD_NAMESPACE, value: fp-workloads}
    - {name: FP_CONNECTED_GATEWAY_NAMESPACE, value: fuzzypeanut-system}
    - {name: FP_REGISTRY_ORIGIN, value: https://client:8443}
    - {name: FP_REGISTRY_CA_FILE, value: /trust/ca.crt}
    - {name: FP_CONTROLLER_ISSUER, value: controller}
    - {name: FP_CONTROLLER_KEY_ID, value: key-1}
    - {name: FP_CONTROLLER_PRIVATE_KEY_FILE, value: /trust/controller.key}
$enrollment_env
    volumeMounts:
    - {name: credentials, mountPath: /trust, readOnly: true}
$enrollment_mount
  volumes:
  - name: credentials
    secret:
      secretName: controller
$enrollment_volume
MANIFEST
}

kubernetes_reconcile() {
    local pod=$1 phase
    start_kubernetes_reconcile "$pod"
    for _ in $(seq 1 90); do
        phase=$(kube -n fp-control get pod "$pod" -o jsonpath='{.status.phase}')
        case "$phase" in Succeeded|Failed) break;; esac
        sleep 1
    done
    kube -n fp-control logs "$pod"
    [[ "$phase" == Succeeded ]]
}

verify_kubernetes_execution() {
    if [[ "$profile" == connected ]]; then
        start_kubernetes_reconcile inspect-fence inspect-handoff
        kube -n fp-control wait --for=jsonpath='{.status.phase}'=Succeeded pod/inspect-fence --timeout=60s
        local principal
        principal=$(kube -n fp-control logs inspect-fence | jq -r '.workloadIdentities[]')
        test "${principal#fp.workload.}" != "$principal"
        if [[ "${FP_TEST_LIVE_READINESS:-0}" == 1 ]]; then
            prepare_kube_readiness_secret "$principal"
        else
            principal=${principal#fp.workload.}
            kube -n fp-workloads create secret generic "fp-workload-${principal:0:48}" \
                --from-literal=tls.crt=fixture --from-literal=tls.key=fixture \
                --from-literal=gateway-ca.crt=fixture --from-literal=readiness.pk8=fixture
        fi
    fi
    if [[ "${FP_TEST_INTERRUPT:-0}" == 1 ]]; then
        hold_registry_journal 25
        start_kubernetes_reconcile interrupted
        local interrupted_uid=
        for _ in $(seq 1 160); do
            interrupted_uid=$(kube -n fp-workloads get deployment -o jsonpath='{.items[*].metadata.uid}')
            if [[ -n "$interrupted_uid" ]]; then break; fi
            sleep 0.05
        done
        test -n "$interrupted_uid"
        local sandbox task
        sandbox=$(docker exec "$node" crictl pods --name '^interrupted$' --namespace fp-control -q)
        test -n "$sandbox"
        task=$(docker exec "$node" crictl ps --pod "$sandbox" -q)
        [[ "$task" =~ ^[a-f0-9]{64}$ ]]
        docker exec "$node" ctr -n k8s.io tasks kill --signal SIGKILL "$task"
        wait "$held"
        test "$(registry_sql -c "SELECT count(*) FROM registry_execution_observation WHERE target='kubernetes'")" = 0
        kubernetes_reconcile launch
        test "$(kube -n fp-workloads get deployment -o jsonpath='{.items[*].metadata.uid}')" = "$interrupted_uid"
        echo 'PASS K3s controller interrupted after Deployment creation and before durable observation; restart adopted the same UID'
    else
        kubernetes_reconcile launch
    fi
    kube -n fp-workloads rollout status deployment -l "fuzzypeanut.io/execution=$owner" --timeout=120s
    kube -n fp-workloads get pods -o json | jq -e --arg suffix "${image##*@}" '
        .items | length == 1 and (.[0].status.containerStatuses[0] | .ready and (.imageID | endswith($suffix)))'
    local uid
    uid=$(kube -n fp-workloads get deployment -o jsonpath='{.items[0].metadata.uid}')
    kubernetes_reconcile resume
    test "$(kube -n fp-workloads get deployment -o jsonpath='{.items[0].metadata.uid}')" = "$uid"
    if [[ "$profile" == connected ]]; then
        kube -n fp-workloads get services -o json | jq -e '.items | length == 1 and
            (.[0].spec | .type == "ClusterIP" and (.externalIPs | length == 0) and
            (.ports | length == 1 and .[0].nodePort == null))'
        echo 'PASS connected K3s workload mounted its scoped Secret and had only a private ClusterIP'
    else
        test -z "$(kube -n fp-workloads get services -o name)"
    fi
    echo 'PASS Restricted K3s ran exact OCI digest, reconciled existing workload and published no listener'
}

verify_kubernetes_withdrawal() {
    if kubernetes_reconcile "withdrawn-${operation:-initial}" >"$root/kube-denied" 2>&1; then cat "$root/kube-denied"; exit 1; fi
    grep -x HANDOFF_DENIED "$root/kube-denied"
    for _ in $(seq 1 90); do
        if [[ -z "$(kube -n fp-workloads get deploy,pods -o name)" ]]; then break; fi
        sleep 1
    done
    test -z "$(kube -n fp-workloads get deploy,pods -o name)"
    if kubernetes_reconcile "cleanup-confirmed-${operation:-initial}" >"$root/kube-cleaned" 2>&1; then cat "$root/kube-cleaned"; exit 1; fi
    grep -x HANDOFF_DENIED "$root/kube-cleaned"
    test -z "$(kube -n fp-workloads get services -o name)"
    echo 'PASS stale authority removed owned K3s deployment, pods and service'
}
