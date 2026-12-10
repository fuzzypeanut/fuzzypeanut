# shellcheck shell=bash disable=SC2034,SC2154
# Kubernetes (Helm) target of suite.sh, sourced when FP_TARGET=helm. It replaces only the steps that touch the
# runtime: the install stages, configuration, signing, Registry and controller procedures in suite.sh are shared.
#
# The platform runs from components/deploy/helm/suite in the fuzzypeanut-system namespace, and applications run in
# fp-workloads through the deployment controller's Kubernetes adapter, under Restricted Pod Security and the
# controller's admission policy. Each service's private files become one Secret (<directory>-runtime); operator
# procedures run as one-shot Pods made from the service's own Pod template, as Compose runs them with `run`.
# The cluster's node must be this host's Kubernetes (single-node K3s): images built here are loaded into its
# containerd with FP_CTR.
fp_target=kubernetes
namespace=fuzzypeanut-system
workloads=fp-workloads
chart=components/deploy/helm/suite
runtime_dirs=(postgres postgres-config identity fp-auth admin-auth authorization audit registry app admin controller activator storage)
deployments=(identity fp-auth admin-auth authorization audit registry app admin controller activator storage)

ns() { kubectl -n "$namespace" "$@"; }
# FP_CTR is a command line (for example "sudo k3s ctr"), split into words on purpose.
# shellcheck disable=SC2086
node_ctr() { $FP_CTR -n k8s.io "$@"; }
exposure() { if [[ "$FP_BIND" == 127.0.0.1 || "$FP_BIND" == ::1 ]]; then echo ClusterIP; else echo LoadBalancer; fi; }

preflight() {
    local tool
    for tool in docker kubectl helm git jq sha256sum stat curl od; do
        command -v "$tool" >/dev/null || fail "$tool is required on the host for FP_TARGET=helm."
    done
    docker info >/dev/null 2>&1 || fail 'This account cannot use the Docker daemon, which builds the images.'
    docker buildx version >/dev/null 2>&1 || fail 'Building images requires the Docker buildx plugin (BuildKit).'
    docker info --format '{{json .DriverStatus}}' | grep -q 'io.containerd.snapshotter' ||
        fail "Docker must use the containerd image store, which keeps image digests for signing. See INSTALL.md, Prerequisites."
    [[ "$(docker version --format '{{.Server.Os}}/{{.Server.Arch}}')" =~ ^linux/(amd64|arm64)$ ]] ||
        fail 'This installer supports Linux AMD64 and ARM64 hosts.'
    kubectl version >/dev/null 2>&1 || fail 'kubectl cannot reach the cluster of its current context (KUBECONFIG).'
    [[ "$(kubectl auth can-i '*' '*' --all-namespaces 2>/dev/null)" == yes ]] ||
        fail 'The installation needs cluster-administrator access: it creates namespaces and an admission policy.'
    kubectl api-resources --api-group=admissionregistration.k8s.io -o name 2>/dev/null | grep -q '^validatingadmissionpolicies' ||
        fail 'The cluster must support ValidatingAdmissionPolicy (Kubernetes 1.30 or later).'
    node_ctr version >/dev/null 2>&1 || fail "FP_CTR ($FP_CTR) cannot reach the node's containerd, which receives the images."
}

# Loads this release's platform and application images into the node, under the names the chart and controller use.
import_images() {
    local image missing=() component app
    local images=()
    for component in identity fp-auth authorization audit registry shell deployment-controller "${apps[@]}"; do
        images+=("fuzzypeanut-$component:$FP_SUITE_TAG")
    done
    for image in "${images[@]}"; do
        node_ctr images ls -q "name==docker.io/library/$image" | grep -q . || missing+=("$image")
    done
    ((${#missing[@]})) || return 0
    say "Loading ${#missing[@]} images into the cluster node"
    docker save "${missing[@]}" | node_ctr images import - >/dev/null
}

# Creates or replaces Secret NAME in SPACE from the regular files of DIRECTORY (relative to the runtime directory).
# Some files belong to service accounts, so they are read as root in a network-less container.
sync_secret() {
    docker run --rm --network none -v "$FP_SECRETS_DIR:/owner:ro" "$python_image" python -B -c '
import base64, json, sys
from pathlib import Path
space, name, directory = sys.argv[1:]
data = {p.name: base64.b64encode(p.read_bytes()).decode() for p in sorted(Path("/owner", directory).iterdir())
        if p.is_file() and not p.is_symlink()}
print(json.dumps({"apiVersion": "v1", "kind": "Secret", "type": "Opaque", "data": data,
                  "metadata": {"name": name, "namespace": space, "labels": {"app.kubernetes.io/part-of": "fuzzypeanut"}}}))' \
        "$1" "$2" "$3" | kubectl apply --server-side --force-conflicts --field-manager fuzzypeanut-installer -f - >/dev/null
}
# Refreshes the Secret of each runtime DIRECTORY whose files changed since its last refresh. Some directories belong
# to service accounts, so their fingerprints (names, sizes and modification times) are read in a container too.
sync_runtime() {
    local dir print
    (($#)) || return 0
    while read -r dir print; do
        [[ "$(cat "$state/.synced-$dir" 2>/dev/null)" == "$print" ]] && continue
        sync_secret "$namespace" "$dir-runtime" "$dir"
        printf '%s\n' "$print" >"$state/.synced-$dir"
    done < <(docker run --rm --network none -v "$FP_SECRETS_DIR:/owner:ro" "$python_image" python -B -c '
import hashlib, sys
from pathlib import Path
for directory in sys.argv[1:]:
    entries = sorted((p.name, p.stat().st_size, p.stat().st_mtime_ns) for p in Path("/owner", directory).iterdir() if p.is_file())
    print(directory, hashlib.sha256(repr(entries).encode()).hexdigest())' "$@")
}
sync_inputs() {
    local dir
    for dir in "$FP_SECRETS_DIR"/application-inputs/fp-application-*; do
        [[ -d "$dir" ]] && sync_secret "$workloads" "${dir##*/}" "application-inputs/${dir##*/}"
    done
    return 0
}

# The platform namespace, the controller's admission policy and the Secrets PostgreSQL and storage start from.
ensure_cluster() {
    kubectl apply -f - >/dev/null <<MANIFEST
apiVersion: v1
kind: Namespace
metadata:
  name: $namespace
  labels: {pod-security.kubernetes.io/enforce: restricted}
MANIFEST
    kubectl apply -f components/deployment-controller/kubernetes/connected-admission.yaml >/dev/null
    sync_runtime postgres postgres-config storage
}

chart_values() {
    local identities app
    identities=$(for app in "${apps[@]}"; do
        if [[ -f "$state/workload-$app" ]]; then sed -n 4p "$state/workload-$app"; fi
    done | tr '\n' ' ')
    chart_args=(--set-string "tag=$FP_SUITE_TAG" --set-string "organization=$FP_ORGANIZATION"
        --set-string "architecture=$(architecture)" --set-string "appOrigin=https://$FP_APP_HOST:$FP_APP_PORT"
        --set-string "adminOrigin=https://$FP_ADMIN_HOST:$FP_ADMIN_PORT" --set-string "expose.type=$(exposure)"
        --set "expose.appPort=$FP_APP_PORT" --set "expose.adminPort=$FP_ADMIN_PORT" --set-string "podCidr=$FP_POD_CIDR"
        --set "mailPublicHosts=$([[ "$FP_MAIL_PUBLIC_HOSTS" == 1 ]] && echo true || echo false)"
        --set-string "applicationConfigIdentities=${identities% }")
}
# Installs or upgrades the release; PLATFORM=false runs only PostgreSQL, storage and the access policies.
release() {
    chart_values
    if [[ "$1" == true ]]; then
        helm upgrade --install fuzzypeanut "$chart" -n "$namespace" "${chart_args[@]}" --set platform=true \
            --wait --timeout 10m >/dev/null
    else
        helm upgrade --install fuzzypeanut "$chart" -n "$namespace" "${chart_args[@]}" --set platform=false >/dev/null
    fi
}

# The Pod template of platform service SERVICE as this release renders it, as JSON.
service_pod() {
    local rendered="$home/.rendered-$FP_SUITE_TAG.json"
    if [[ ! -s "$rendered" ]]; then
        chart_values
        helm template fuzzypeanut "$chart" -n "$namespace" "${chart_args[@]}" --set platform=true \
            --show-only templates/platform.yaml | kubectl create --dry-run=client -o json -f - >"$rendered.partial"
        mv "$rendered.partial" "$rendered"
    fi
    jq -ce --arg name "$1" '[.items[] | select(.kind == "Deployment" and .metadata.name == $name)][0].spec.template.spec' "$rendered"
}
pod_security='{"automountServiceAccountToken":false,"securityContext":{"runAsNonRoot":true,"runAsUser":999,"runAsGroup":999,"fsGroup":999,"seccompProfile":{"type":"RuntimeDefault"}}}'
container_security='{"allowPrivilegeEscalation":false,"readOnlyRootFilesystem":true,"capabilities":{"drop":["ALL"]}}'

# Runs one Pod with SPEC (a Pod spec as JSON) to completion in the platform namespace. Prints its output, and fails
# with that output on standard error if the command failed.
run_pod() {
    local pod phase reason output
    pod="fp-op-$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')"
    jq -n --arg pod "$pod" --argjson spec "$1" '{apiVersion: "v1", kind: "Pod", metadata: {name: $pod,
        labels: {"app.kubernetes.io/name": "operator", "app.kubernetes.io/part-of": "fuzzypeanut"}},
        spec: ($spec + {restartPolicy: "Never"})}' | ns create -f - >/dev/null
    for _ in $(seq 1 900); do
        phase=$(ns get pod "$pod" -o jsonpath='{.status.phase}')
        case "$phase" in Succeeded|Failed) break ;; esac
        reason=$(ns get pod "$pod" -o jsonpath='{.status.containerStatuses[0].state.waiting.reason}')
        case "$reason" in ErrImageNeverPull|ErrImagePull|ImagePullBackOff|InvalidImageName|CreateContainerConfigError|CreateContainerError)
            phase="Failed ($reason)"; break ;;
        esac
        sleep 1
    done
    output=$(ns logs "$pod" 2>&1 || true)
    ns delete pod "$pod" --wait=false >/dev/null 2>&1 || true
    if [[ "$phase" == Succeeded ]]; then
        [[ -z "$output" ]] || printf '%s\n' "$output"
        return 0
    fi
    printf '%s\n' "$output" "Operator Pod ended: ${phase:-not started}" >&2
    return 1
}
# operator SERVICE DATABASE ARGS... as in suite.sh: the service's own Pod, its arguments replaced, with the operator
# directory at /bootstrap and DATABASE's migration credentials.
operator_pod() {
    local service=$1 database=$2 extra=$3
    shift 3
    sync_runtime operator "$service"
    service_pod "$service" | jq -c --arg db "$database" --argjson extra "$extra" '
        .containers[0] |= (del(.readinessProbe, .ports) | .args = $ARGS.positional
            | .env = ([.env[]? | select(.name != "FP_DATABASE_URL_FILE")] + [{name: "FP_DATABASE_URL_FILE", value: "/bootstrap/\($db)-url"}])
            | .volumeMounts += [{name: "bootstrap", mountPath: "/bootstrap", readOnly: true}] + $extra.mounts)
        | .volumes += [{name: "bootstrap", secret: {secretName: "operator-runtime", defaultMode: 288}}] + $extra.volumes
        | del(.serviceAccountName) | .automountServiceAccountToken = false' --args "$@"
}
operator() {
    local service=$1 database=$2 spec
    shift 2
    spec=$(operator_pod "$service" "$database" '{"mounts":[],"volumes":[]}' "$@")
    run_pod "$spec"
}
operator_file() {
    local file=$1 service=$2 database=$3 secret spec status=0
    shift 3
    secret="fp-op-file-$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')"
    ns create secret generic "$secret" --from-file=invitation="$file" >/dev/null
    spec=$(operator_pod "$service" "$database" "{\"mounts\":[{\"name\":\"enrollment\",\"mountPath\":\"/enrollment\",\"readOnly\":true}],
        \"volumes\":[{\"name\":\"enrollment\",\"secret\":{\"secretName\":\"$secret\",\"defaultMode\":288}}]}" "$@")
    run_pod "$spec" || status=$?
    ns delete secret "$secret" >/dev/null 2>&1 || true
    return "$status"
}
controller() { ns exec deploy/controller -- /usr/local/bin/fp-deployment-controller "$@"; }
activator() { ns exec deploy/activator -- /usr/local/bin/fp-deployment-controller "$@"; }

provision() {
    local spec
    sync_runtime operator postgres-config
    spec=$(jq -cn --arg image "$postgres_image" --argjson base "$pod_security" --argjson security "$container_security" '$base + {
        containers: [{name: "provision", image: "docker.io/library/\($image)", imagePullPolicy: "IfNotPresent",
            command: (["sh", "-ec", "export PGHOST=postgres PGSSLMODE=verify-full PGSSLROOTCERT=/bootstrap/ca.crt PGUSER=postgres PGPASSWORD=\"$(cat /bootstrap/admin-password)\"; for service in \"$@\"; do sh /etc/fp/provision-db.sh \"$service\" \"/bootstrap/$service-migration-password\" \"/bootstrap/$service-runtime-password\" >/dev/null; done", "sh"] + $ARGS.positional),
            securityContext: $security,
            volumeMounts: [{name: "bootstrap", mountPath: "/bootstrap", readOnly: true}, {name: "config", mountPath: "/etc/fp", readOnly: true},
                           {name: "tmp", mountPath: "/tmp"}]}],
        volumes: [{name: "bootstrap", secret: {secretName: "operator-runtime", defaultMode: 288}},
                  {name: "config", secret: {secretName: "postgres-config-runtime", defaultMode: 288}},
                  {name: "tmp", emptyDir: {medium: "Memory", sizeLimit: "16Mi"}}]}' --args "$@")
    run_pod "$spec" >/dev/null
}
migrate_app() {
    local spec
    sync_runtime operator
    spec=$(jq -cn --arg image "docker.io/library/fuzzypeanut-$1:$FP_SUITE_TAG" --arg app "$1" --argjson base "$pod_security" \
        --argjson security "$container_security" '$base + {
        containers: [{name: "migrate", image: $image, imagePullPolicy: "Never", args: ["migrate"], securityContext: $security,
            env: [{name: "FP_DATABASE_URL_FILE", value: "/bootstrap/\($app)-url"}],
            volumeMounts: [{name: "bootstrap", mountPath: "/bootstrap", readOnly: true}, {name: "tmp", mountPath: "/tmp"}]}],
        volumes: [{name: "bootstrap", secret: {secretName: "operator-runtime", defaultMode: 288}},
                  {name: "tmp", emptyDir: {medium: "Memory", sizeLimit: "16Mi"}}]}')
    run_pod "$spec" >/dev/null
}

# Runs a helper Pod (PostgreSQL's image, which has tar) with claim CLAIM at /data until stop_helper deletes it.
start_helper() {
    local pod=$1 claim=$2 read_only=$3
    ns delete pod "$pod" --ignore-not-found --wait=true >/dev/null
    jq -n --arg pod "$pod" --arg image "docker.io/library/$postgres_image" --arg claim "$claim" --argjson ro "$read_only" \
        --argjson base "$pod_security" --argjson security "$container_security" '{apiVersion: "v1", kind: "Pod",
        metadata: {name: $pod, labels: {"app.kubernetes.io/name": "operator", "app.kubernetes.io/part-of": "fuzzypeanut"}},
        spec: ($base + {restartPolicy: "Never", containers: [{name: "helper", image: $image, imagePullPolicy: "IfNotPresent",
            command: ["sleep", "3600"], securityContext: $security,
            volumeMounts: [{name: "data", mountPath: "/data", readOnly: $ro}]}],
            volumes: [{name: "data", persistentVolumeClaim: {claimName: $claim}}]})}' | ns create -f - >/dev/null
    ns wait --for=condition=Ready "pod/$pod" --timeout=10m >/dev/null
}
stop_helper() { ns delete pod "$1" --wait=false >/dev/null 2>&1 || true; }

# Copies new package blobs to the claim the Registry and the workspace Gateway read.
secure_packages() {
    start_helper fp-packages packages false
    docker run --rm --network none -v "$FP_SECRETS_DIR/packages:/packages:ro" --entrypoint sh "$postgres_image" -ec \
        'cd /packages && find . -type f | tar -cf - -T -' |
        ns exec -i fp-packages -- tar -xf - -C /data --skip-old-files --no-same-owner --no-same-permissions
    stop_helper fp-packages
}

database_up() {
    if helm status fuzzypeanut -n "$namespace" >/dev/null 2>&1; then
        ns scale statefulset/postgres --replicas=1 >/dev/null
    else
        ensure_cluster
        release false
    fi
    ns rollout status statefulset/postgres --timeout=10m >/dev/null
}

start_platform() {
    say 'Starting the platform on Kubernetes'
    ensure_cluster
    if done_stage inputs; then approve_inputs; fi
    # Every start reloads each service's Secret, so files changed while it was stopped take effect.
    rm -f "$state"/.synced-*
    sync_runtime "${runtime_dirs[@]}"
    sync_inputs
    database_up
    release true
    ns scale deployment "${deployments[@]}" --replicas=1 >/dev/null
    ns rollout restart deployment "${deployments[@]}" >/dev/null
    local deployment
    for deployment in "${deployments[@]}"; do ns rollout status "deployment/$deployment" --timeout=10m >/dev/null; done
}
approve_inputs() { configure approvals "$FP_ORGANIZATION"; }
platform_restart() {
    local services=("$@") service
    ((${#services[@]})) || services=("${deployments[@]}")
    sync_runtime "${services[@]}"
    ns rollout restart "${services[@]/#/deployment/}" >/dev/null
    for service in "${services[@]}"; do ns rollout status "deployment/$service" --timeout=10m >/dev/null; done
}
platform_stop() {
    local selector=app.kubernetes.io/part-of=fuzzypeanut
    if (($#)); then
        ns scale deployment "$@" --replicas=0 >/dev/null
        selector="app.kubernetes.io/name in ($(IFS=,; echo "$*"))"
    else
        ns scale deployment --all --replicas=0 >/dev/null
        ns scale statefulset --all --replicas=0 >/dev/null
    fi
    ns wait --for=delete pod -l "$selector" --timeout=5m >/dev/null 2>&1 || true
}
# The controller reads its approval file and, for the installed fences, projects application.json.
refresh_controller() {
    sync_runtime controller
    sync_inputs
    release true
    ns rollout restart deployment/controller >/dev/null
    ns rollout status deployment/controller --timeout=10m >/dev/null
}

# Before the controller reconciles APP: its signed image under the approved reference on the node, its credential
# Secret, and the operator's egress policy for exactly this workload (DNS, PostgreSQL, Authorization and Audit).
prepare_workload() {
    provision_workload "$@"
    refresh_controller
    # The controller's watcher may have started this new fence before it knew the fence receives application.json;
    # such a Deployment would never match, so remove it and let the reconcile below create the approved one.
    kubectl -n "$workloads" delete deployment "$3" --ignore-not-found --wait=true >/dev/null
}
provision_workload() {
    local app=$1 principal=$2 host=$3 approved=$4 reference hash
    reference=${approved#docker.io/}
    [[ "$reference" == */* ]] || reference="library/$reference"
    node_ctr images tag --force "docker.io/library/fuzzypeanut-$app:$FP_SUITE_TAG" "docker.io/$reference" >/dev/null
    hash=${principal#fp.workload.}
    sync_secret "$workloads" "fp-workload-${hash:0:48}" "workload-credentials/$principal"
    kubectl apply -f - >/dev/null <<MANIFEST
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: fp-egress-${host#fp-}, namespace: $workloads}
spec:
  podSelector: {matchLabels: {fuzzypeanut.io/workload: $host}}
  policyTypes: [Egress]
  egress:
  - to: [{namespaceSelector: {matchLabels: {kubernetes.io/metadata.name: kube-system}}, podSelector: {matchLabels: {k8s-app: kube-dns}}}]
    ports: [{protocol: UDP, port: 53}, {protocol: TCP, port: 53}]
  - to: [{namespaceSelector: {matchLabels: {kubernetes.io/metadata.name: $namespace}}, podSelector: {matchLabels: {app.kubernetes.io/name: postgres}}}]
    ports: [{protocol: TCP, port: 5432}]
  - to:
    - {namespaceSelector: {matchLabels: {kubernetes.io/metadata.name: $namespace}}, podSelector: {matchLabels: {app.kubernetes.io/name: authorization}}}
    - {namespaceSelector: {matchLabels: {kubernetes.io/metadata.name: $namespace}}, podSelector: {matchLabels: {app.kubernetes.io/name: audit}}}
    ports: [{protocol: TCP, port: 8443}]
MANIFEST
}
# Every start re-provisions the installed workloads, so a restored installation also runs on a new cluster.
eval "compose_$(declare -f reconcile_applications)"
reconcile_applications() {
    local app fence host request principal approved
    for app in "${apps[@]}"; do
        [[ -f "$state/workload-$app" ]] || continue
        approved=
        { read -r fence; read -r host; read -r request; read -r principal; read -r approved || true; } <"$state/workload-$app"
        if [[ -n "$approved" ]]; then provision_workload "$app" "$principal" "$host" "$approved"; fi
    done
    refresh_controller
    compose_reconcile_applications
}
workload_logs() { kubectl -n "$workloads" logs "deployment/$1" --tail 30 >&2 || true; }
workload_ready() { kubectl -n "$workloads" rollout status "deployment/$1" --timeout=120s >/dev/null; }
stop_workload() {
    local fence host request expected actual
    [[ -f "$state/workload-$1" ]] || return 0
    { read -r fence; read -r host; read -r request; } <"$state/workload-$1"
    expected=$(printf '%s' "$FP_ORGANIZATION/$request/$fence" | sha256sum | cut -c1-32)
    actual=$(kubectl -n "$workloads" get deployment "$host" -o jsonpath='{.metadata.labels.fuzzypeanut\.io/execution}' 2>/dev/null || true)
    if [[ "$actual" == "$expected" ]]; then kubectl -n "$workloads" delete deployment "$host" --wait=true >/dev/null; fi
}

show_status() {
    local app host
    ns get pods -l app.kubernetes.io/part-of=fuzzypeanut
    for app in "${apps[@]}"; do
        if [[ -f "$state/workload-$app" ]]; then
            host=$(sed -n 2p "$state/workload-$app")
            printf '%-14s %s\n' "$app" "$(kubectl -n "$workloads" get deployment "$host" \
                -o jsonpath='{.status.readyReplicas}/{.spec.replicas} ready' 2>/dev/null || echo missing)"
        else
            printf '%-14s %s\n' "$app" 'not installed'
        fi
    done
}

# Forwards both Shells to FP_BIND until interrupted (the ClusterIP default keeps them inside the cluster).
forward() {
    local pids=()
    ns port-forward --address "$FP_BIND" service/app "$FP_APP_PORT:$FP_APP_PORT" >/dev/null & pids+=($!)
    ns port-forward --address "$FP_BIND" service/admin "$FP_ADMIN_PORT:$FP_ADMIN_PORT" >/dev/null & pids+=($!)
    trap 'kill "${pids[@]}" 2>/dev/null' EXIT INT TERM
    echo "Forwarding https://$FP_APP_HOST:$FP_APP_PORT and https://$FP_ADMIN_HOST:$FP_ADMIN_PORT on $FP_BIND; Ctrl-C stops."
    wait -n "${pids[@]}"
}
eval "compose_$(declare -f check_shells)"
check_shells() {
    local pids=() status=0
    if [[ "$(exposure)" == ClusterIP ]] && ! curl -sk --max-time 2 -o /dev/null "https://127.0.0.1:$FP_APP_PORT/"; then
        ns port-forward --address 127.0.0.1 service/app "$FP_APP_PORT:$FP_APP_PORT" >/dev/null & pids+=($!)
        ns port-forward --address 127.0.0.1 service/admin "$FP_ADMIN_PORT:$FP_ADMIN_PORT" >/dev/null & pids+=($!)
        sleep 3
        ( compose_check_shells 127.0.0.1 ) || status=$?
        kill "${pids[@]}" 2>/dev/null || true
        return "$status"
    fi
    compose_check_shells
}

dump_database() {
    ns exec statefulset/postgres -- sh -ec 'export PGPASSWORD="$(cat /run/fp/admin-password)"; exec pg_dumpall -U postgres --clean --if-exists'
}
load_database() {
    ns exec -i statefulset/postgres -- sh -ec \
        'export PGPASSWORD="$(cat /run/fp/admin-password)"; exec psql -X -q -v ON_ERROR_STOP=0 -U postgres -d postgres'
}
archive_objects() {
    start_helper fp-objects storage-data true
    ns exec fp-objects -- tar czf - -C /data .
    stop_helper fp-objects
}
restore_objects() {
    # The restored state names Secrets of the cluster it was backed up from; create every Secret afresh.
    rm -f "$state"/.synced-* "$home"/.rendered-*
    ensure_cluster
    release false
    ns scale deployment/storage --replicas=0 >/dev/null
    start_helper fp-objects storage-data false
    ns exec -i fp-objects -- tar xzf - -C /data --no-same-owner
    stop_helper fp-objects
    ns scale deployment/storage --replicas=1 >/dev/null
}
# Removes the release, the workloads and the PostgreSQL, object and package claims before a restore.
reset_data() {
    helm uninstall fuzzypeanut -n "$namespace" --wait >/dev/null 2>&1 || true
    kubectl -n "$workloads" delete deployment,service --all --wait=true >/dev/null 2>&1 || true
    ns delete pod -l app.kubernetes.io/name=operator --wait=true >/dev/null 2>&1 || true
    ns delete pvc data-postgres-0 storage-data packages --wait=true >/dev/null 2>&1 || true
    rm -f "$state"/.synced-* "$home"/.rendered-*
}
remove_installation() {
    stop_applications
    helm uninstall fuzzypeanut -n "$namespace" --wait >/dev/null 2>&1 || true
    kubectl -n "$workloads" delete deployment,service --all --wait=true >/dev/null 2>&1 || true
    if [[ "${1:-}" == --delete-data ]]; then
        [[ -f "$settings" && "$home" != "$HOME" && "$home" != / ]] || fail "$home does not look like an installation directory."
        kubectl delete namespace "$workloads" "$namespace" --wait=true >/dev/null 2>&1 || true
        kubectl delete -f components/deployment-controller/kubernetes/connected-admission.yaml >/dev/null 2>&1 || true
        docker run --rm --network none -v "$(dirname "$home"):/parent" --entrypoint sh "$postgres_image" -ec \
            'rm -rf "/parent/$1"' sh "$(basename "$home")"
        echo 'Removed the installation and deleted all of its data.'
    else
        echo "Removed the release. Data is retained in its persistent volume claims and $home; start resumes it."
    fi
}
