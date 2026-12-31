# shellcheck shell=bash disable=SC2034,SC2154
# Kubernetes (Helm) target of suite.sh, sourced when FP_TARGET=helm. It replaces only the steps that touch the
# runtime: the install stages, configuration, signing, Registry and controller procedures in suite.sh are shared.
#
# The platform runs from components/deploy/helm/suite in the fuzzypeanut-system namespace, and applications run in
# fp-workloads through the deployment controller's Kubernetes adapter, under Restricted Pod Security and the
# controller's admission policy. Each service's private files become one Secret (<directory>-runtime); operator
# procedures run as one-shot Pods made from the service's own Pod template, as Compose runs them with `run`.
# The cluster's node must be this host's Kubernetes (single-node K3s): images built here are loaded into its
# containerd with FP_CTR, and each application's image is named there under the digest reference its signed release
# approves, which the kubelet then runs (PRD 0031 decision Q5). A published release (PRD 0040 increment 5) instead
# loads every platform, infrastructure, helper and application image from its verified blobs under the digest
# reference its suite.json or source index names, and the chart runs those references, so nothing is pulled or built.
# The seven applications are installed from the local (or official)
# source as on Compose; the fetcher reads a copy of FP_HOME/runtime/sources in the `sources` claim, and the
# controller provisions, enrolls and starts each workload. The secrets it generates live only in its fp-generated-*
# Secrets, so backups carry them.
#
# The installation is bound to one cluster: install records its identifier, the kubeconfig and context it used, and
# that cluster's API server and kube-system namespace UID in FP_HOME/cluster. Every later command uses exactly that
# kubeconfig and context and stops before changing anything if they reach another cluster. Everything the
# installation, its release and its deployment controller create carries the label fuzzypeanut.io/installation, and
# removal deletes only objects with this installation's label.
fp_target=kubernetes
namespace=fuzzypeanut-system
workloads=fp-workloads
chart=components/deploy/helm/suite
runtime_dirs=(postgres postgres-config identity "${auth_services[@]}" authorization audit registry app admin controller activator storage)
deployments=(identity "${auth_services[@]}" authorization audit registry fetcher app admin controller activator storage)

cluster_file="$home/cluster"
owned="fuzzypeanut.io/installation"
kubectl() { KUBECONFIG=$FP_KUBECONFIG command kubectl --context "$FP_KUBE_CONTEXT" "$@"; }
helm() { KUBECONFIG=$FP_KUBECONFIG command helm --kube-context "$FP_KUBE_CONTEXT" "$@"; }
ns() { kubectl -n "$namespace" "$@"; }
# The API server and kube-system namespace UID of the cluster the bound context reaches.
cluster_identity() {
    printf '%s %s\n' "$(kubectl config view --minify -o jsonpath='{.clusters[0].cluster.server}')" \
        "$(kubectl get namespace kube-system -o jsonpath='{.metadata.uid}')"
}
# Loads the installation's cluster binding and verifies it still reaches the same cluster. install and restore into an
# empty FP_HOME record a new binding from KUBECONFIG and FP_KUBE_CONTEXT (default: the current context).
bind_cluster() {
    local identity path
    if [[ -f "$cluster_file" ]]; then
        # shellcheck disable=SC1090
        source "$cluster_file"
        identity=$(cluster_identity 2>/dev/null) || identity='unreachable'
        [[ "$identity" == "$FP_KUBE_SERVER $FP_KUBE_SYSTEM_UID" ]] || fail "Context $FP_KUBE_CONTEXT in $FP_KUBECONFIG \
no longer reaches the cluster this installation runs on (API server $FP_KUBE_SERVER, kube-system $FP_KUBE_SYSTEM_UID; \
now: $identity). Nothing was changed."
        return
    fi
    [[ "$1" == install || "$1" == restore ]] || fail "$home has no Kubernetes installation. Run install first."
    FP_KUBECONFIG=${KUBECONFIG:-$HOME/.kube/config}
    IFS=: read -ra path <<<"$FP_KUBECONFIG"
    for path in "${path[@]}"; do [[ "$path" == /* ]] || fail 'KUBECONFIG must list absolute paths.'; done
    FP_KUBE_CONTEXT=${FP_KUBE_CONTEXT:-$(KUBECONFIG=$FP_KUBECONFIG command kubectl config current-context 2>/dev/null || true)}
    [[ -n "$FP_KUBE_CONTEXT" ]] || fail 'Set FP_KUBE_CONTEXT, or a current context in KUBECONFIG, for the cluster to install on.'
    identity=$(cluster_identity 2>/dev/null) || fail "kubectl cannot reach the cluster of context $FP_KUBE_CONTEXT."
    read -r FP_KUBE_SERVER FP_KUBE_SYSTEM_UID <<<"$identity"
    [[ -n "$FP_KUBE_SERVER" && -n "$FP_KUBE_SYSTEM_UID" ]] || fail "Context $FP_KUBE_CONTEXT names no reachable cluster."
    FP_INSTALLATION=$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')
    # restore records the cluster only once it has accepted the backup.
    [[ "$1" == restore ]] || record_cluster
}
record_cluster() {
    [[ ! -f "$cluster_file" ]] || return 0
    install -d -m 700 "$home"
    printf 'FP_INSTALLATION=%q\nFP_KUBECONFIG=%q\nFP_KUBE_CONTEXT=%q\nFP_KUBE_SERVER=%q\nFP_KUBE_SYSTEM_UID=%q\n' \
        "$FP_INSTALLATION" "$FP_KUBECONFIG" "$FP_KUBE_CONTEXT" "$FP_KUBE_SERVER" "$FP_KUBE_SYSTEM_UID" >"$cluster_file.partial"
    mv "$cluster_file.partial" "$cluster_file"
}
# FP_CTR is a command line (for example "sudo k3s ctr"), split into words on purpose.
# shellcheck disable=SC2086
node_ctr() { $FP_CTR -n k8s.io "$@"; }
exposure() { if [[ "$FP_BIND" == 127.0.0.1 || "$FP_BIND" == ::1 ]]; then echo ClusterIP; else echo LoadBalancer; fi; }

preflight() {
    local tool tools=(docker kubectl helm jq sha256sum stat od tar)
    # A release builds nothing; from a mirror directory it downloads nothing either (as on Compose).
    if [[ "$fp_source" == local ]]; then tools+=(git curl); elif [[ ! -d "${FP_MIRROR:-}" ]]; then tools+=(curl); fi
    for tool in "${tools[@]}"; do
        command -v "$tool" >/dev/null || fail "$tool is required on the host for FP_TARGET=helm."
    done
    docker info >/dev/null 2>&1 || fail 'This account cannot use the Docker daemon, which runs the installer helpers.'
    [[ "$fp_source" != local ]] || docker buildx version >/dev/null 2>&1 ||
        fail 'Building images requires the Docker buildx plugin (BuildKit).'
    docker info --format '{{json .DriverStatus}}' | grep -q 'io.containerd.snapshotter' ||
        fail "Docker must use the containerd image store, which keeps image digests for signing. See INSTALL.md, Prerequisites."
    [[ "$(docker version --format '{{.Server.Os}}/{{.Server.Arch}}')" =~ ^linux/(amd64|arm64)$ ]] ||
        fail 'This installer supports Linux AMD64 and ARM64 hosts.'
    kubectl version >/dev/null 2>&1 || fail "kubectl cannot reach the cluster of context $FP_KUBE_CONTEXT."
    [[ "$(kubectl auth can-i '*' '*' --all-namespaces 2>/dev/null)" == yes ]] ||
        fail 'The installation needs cluster-administrator access: it creates namespaces and an admission policy.'
    # Read whole (grep -q would end the pipe early), and retried briefly: a cluster just started may still be
    # publishing its API groups.
    local resources
    for _ in $(seq 1 30); do
        resources=$(kubectl api-resources --api-group=admissionregistration.k8s.io -o name 2>/dev/null || true)
        [[ $'\n'"$resources" == *$'\n'validatingadmissionpolicies* ]] && break
        sleep 2
    done
    [[ $'\n'"$resources" == *$'\n'validatingadmissionpolicies* ]] ||
        fail "The cluster must support ValidatingAdmissionPolicy (Kubernetes 1.30 or later)."
    node_ctr version >/dev/null 2>&1 || fail "FP_CTR ($FP_CTR) cannot reach the node's containerd, which receives the images."
}

# Loads this release's platform and application images into the node, under the names the chart and controller use.
# A published release loads each from its verified blobs under its digest reference (release.sh); a checkout loads
# its own builds.
import_images() {
    if [[ "$fp_source" == release ]]; then release_node_images "$@"; return; fi
    local image missing=() component
    local images=() components=(identity "$auth_image" authorization audit registry shell deployment-controller)
    if [[ "${1:-}" != platform ]]; then components+=("${apps[@]}"); fi
    for component in "${components[@]}"; do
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
space, name, directory, owner = sys.argv[1:]
data = {p.name: base64.b64encode(p.read_bytes()).decode() for p in sorted(Path("/owner", directory).iterdir())
        if p.is_file() and not p.is_symlink()}
print(json.dumps({"apiVersion": "v1", "kind": "Secret", "type": "Opaque", "data": data,
                  "metadata": {"name": name, "namespace": space,
                               "labels": {"app.kubernetes.io/part-of": "fuzzypeanut", "fuzzypeanut.io/installation": owner}}}))' \
        "$1" "$2" "$3" "$FP_INSTALLATION" | kubectl apply --server-side --force-conflicts --field-manager fuzzypeanut-installer -f - >/dev/null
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
sync_secrets() {
    rm -f "$state"/.synced-*
    sync_runtime operator "${runtime_dirs[@]}"
    sync_inputs
}
sync_inputs() {
    local dir
    for dir in "$FP_SECRETS_DIR"/application-inputs/fp-application-*; do
        [[ -d "$dir" ]] && sync_secret "$workloads" "${dir##*/}" "application-inputs/${dir##*/}"
    done
    return 0
}

admission=components/deployment-controller/kubernetes/connected-admission.yaml
# The installation label of cluster-scoped object OBJECT (kind/name), empty if it has none; fails if it is absent.
owner_of() { kubectl get "$1" -o jsonpath='{.metadata.labels.fuzzypeanut\.io/installation}' 2>/dev/null; }
# The platform namespace, the controller's admission policy and the Secrets PostgreSQL and storage start from. A
# namespace or policy that existed before this installation is used but never labelled, so removal never deletes it.
ensure_cluster() {
    local owner
    if owner=$(owner_of "namespace/$namespace"); then
        [[ -z "$owner" || "$owner" == "$FP_INSTALLATION" ]] ||
            fail "Namespace $namespace belongs to another FuzzyPeanut installation ($owner). Nothing was changed."
        kubectl label --overwrite namespace "$namespace" pod-security.kubernetes.io/enforce=restricted >/dev/null
    else
        kubectl create -f - >/dev/null <<MANIFEST
apiVersion: v1
kind: Namespace
metadata:
  name: $namespace
  labels: {pod-security.kubernetes.io/enforce: restricted, $owned: "$FP_INSTALLATION"}
MANIFEST
    fi
    local existed=0 migration=0
    owner_of validatingadmissionpolicy/fp-connected-workloads >/dev/null && existed=1
    owner_of validatingadmissionpolicy/fp-migration-pods >/dev/null && migration=1
    kubectl apply -f "$admission" >/dev/null
    ((existed)) || kubectl label validatingadmissionpolicy/fp-connected-workloads \
        validatingadmissionpolicybinding/fp-connected-workloads "$owned=$FP_INSTALLATION" >/dev/null
    ((migration)) || kubectl label validatingadmissionpolicy/fp-migration-pods \
        validatingadmissionpolicybinding/fp-migration-pods "$owned=$FP_INSTALLATION" >/dev/null
    sync_runtime postgres postgres-config storage
}

chart_values() {
    chart_args=(--set-string "tag=$FP_SUITE_TAG" --set-string "organization=$FP_ORGANIZATION"
        --set-string "architecture=$(architecture)" --set-string "appOrigin=https://$FP_APP_HOST:$FP_APP_PORT"
        --set-string "adminOrigin=https://$FP_ADMIN_HOST:$FP_ADMIN_PORT" --set-string "expose.type=$(exposure)"
        --set "expose.appPort=$FP_APP_PORT" --set "expose.adminPort=$FP_ADMIN_PORT" --set-string "podCidr=$FP_POD_CIDR"
        --set "mailPublicHosts=$([[ "$FP_MAIL_PUBLIC_HOSTS" == 1 ]] && echo true || echo false)"
        --set "filesExternalStorage.enabled=$([[ "$FP_FILES_EXTERNAL_STORAGE" == 1 ]] && echo true || echo false)"
        --set sources.enabled=true --set-string sources.localStorage=2Gi --set-string "installation=$FP_INSTALLATION"
        --set-string "dataMark=$(data_mark)")
    # Private mail servers the operator approved with suite.sh mail-servers: their networks and ports.
    [[ ! -s "$state/mail-egress.json" ]] || chart_args+=(--set-json "mailPrivateServers=$(cat "$state/mail-egress.json")")
    # Contacts' direct imports, switched with suite.sh contacts-migration-access, and the pinned addresses the operator
    # approved with suite.sh contacts-migration.
    chart_args+=(--set "contactsMigration.enabled=$([[ "$FP_CONTACTS_MIGRATION" == 1 ]] && echo true || echo false)")
    [[ ! -s "$state/contacts-migration-egress.json" ]] ||
        chart_args+=(--set-json "contactsMigration.pinned=$(cat "$state/contacts-migration-egress.json")")
    # The calendar servers approved with suite.sh outside-access.
    [[ ! -s "$state/calendar-subscriptions.json" ]] ||
        chart_args+=(--set-json "calendarSubscriptions=$(jq -c 'map({cidr, ports})' "$state/calendar-subscriptions.json")")
    [[ ! -s "$state/model-servers.json" ]] ||
        chart_args+=(--set-json "modelServers=$(jq -c '{public, servers: [.servers[] | {cidrs, port}]}' "$state/model-servers.json")")
    # PRD 0041: FP_IDENTITY=oidc runs the two OIDC adapters (oidc-app, oidc-admin) instead of fp-auth and admin-auth,
    # with egress only to the approved address of the issuer's host.
    chart_args+=(--set-string "identity.provider=$FP_IDENTITY")
    if [[ "$FP_IDENTITY" == oidc ]]; then
        local authority=${FP_OIDC_ISSUER#https://} port=443 prefix=32
        authority=${authority%%/*}
        [[ "$authority" != *:* ]] || port=${authority##*:}
        [[ "$FP_OIDC_EGRESS" != *:* ]] || prefix=128
        chart_args+=(--set-json "oidcProviders=$(jq -cn --arg cidr "$FP_OIDC_EGRESS/$prefix" --argjson port "$port" \
            '[("app", "admin") | {id: ., provider: "oidc", proofIssuer: "fp.oidc.provider", profile: "default", shell: .,
              egress: [{cidr: $cidr, port: $port}]}]')")
    fi
    # A published release runs exactly the references its verified suite.json pins (R-9).
    if [[ "$fp_source" == release ]]; then
        local plan=$home/verified-plan/plan.json name
        for name in identity fp-auth authorization audit registry shell deployment-controller; do
            chart_args+=(--set-string "platformImages.$name=$(jq -er --arg name "$name" '.images[$name]' "$plan")")
        done
        chart_args+=(--set-string "images.postgres=$(jq -er '.images.postgres' "$plan")"
            --set-string "images.storage=$(jq -er '.images["object-storage"]' "$plan")")
    fi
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
            --show-only templates/platform.yaml ${auth_overlay:+--show-only templates/oidc.yaml} |
            kubectl create --dry-run=client -o json -f - >"$rendered.partial"
        mv "$rendered.partial" "$rendered"
    fi
    # kubectl prints one List or a stream of objects, depending on its version.
    jq -sce --arg name "$1" '[.[] | (.items? // [.])[] | select(.kind == "Deployment" and .metadata.name == $name)][0].spec.template.spec' \
        "$rendered"
}
pod_security='{"automountServiceAccountToken":false,"securityContext":{"runAsNonRoot":true,"runAsUser":999,"runAsGroup":999,"fsGroup":999,"seccompProfile":{"type":"RuntimeDefault"}}}'
container_security='{"allowPrivilegeEscalation":false,"readOnlyRootFilesystem":true,"capabilities":{"drop":["ALL"]}}'

# Runs one Pod with SPEC (a Pod spec as JSON) to completion in the platform namespace. Prints its output, and fails
# with that output on standard error if the command failed.
run_pod() {
    local pod phase reason output
    pod="fp-op-$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')"
    jq -n --arg pod "$pod" --argjson spec "$1" '{apiVersion: "v1", kind: "Pod", metadata: {name: $pod,
        labels: {"app.kubernetes.io/name": "operator", "app.kubernetes.io/part-of": "fuzzypeanut", "fuzzypeanut.io/installation": $owner}},
        spec: ($spec + {restartPolicy: "Never"})}' --arg owner "$FP_INSTALLATION" | ns create -f - >/dev/null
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
# End jq option parsing before passing any operator or PostgreSQL arguments, including dash-prefixed values.
operator_pod() {
    local service=$1 database=$2 extra=$3
    shift 3
    # The fetcher runs with the Registry's runtime Secret.
    sync_runtime operator "${service/#fetcher/registry}"
    service_pod "$service" | jq -c --arg db "$database" --argjson extra "$extra" '
        .containers[0] |= (del(.readinessProbe, .ports) | .args = $ARGS.positional
            | .env = ([.env[]? | select(.name != "FP_DATABASE_URL_FILE")] + [{name: "FP_DATABASE_URL_FILE", value: "/bootstrap/\($db)-url"}])
            | .volumeMounts += [{name: "bootstrap", mountPath: "/bootstrap", readOnly: true}] + $extra.mounts)
        | .volumes += [{name: "bootstrap", secret: {secretName: "operator-runtime", defaultMode: 288}}] + $extra.volumes
        | del(.serviceAccountName) | .automountServiceAccountToken = false' --args -- "$@"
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
    ns label secret "$secret" "$owned=$FP_INSTALLATION" >/dev/null
    spec=$(operator_pod "$service" "$database" "{\"mounts\":[{\"name\":\"enrollment\",\"mountPath\":\"/enrollment\",\"readOnly\":true}],
        \"volumes\":[{\"name\":\"enrollment\",\"secret\":{\"secretName\":\"$secret\",\"defaultMode\":288}}]}" "$@")
    run_pod "$spec" || status=$?
    ns delete secret "$secret" >/dev/null 2>&1 || true
    return "$status"
}
controller() { ns exec deploy/controller -- /usr/local/bin/fp-deployment-controller "$@"; }
controller_hold() { ns exec -i deploy/controller -- /usr/local/bin/fp-deployment-controller hold-repairs; }

# Runs SCRIPT ARGS... in a Pod as the PostgreSQL administrator. The Service's endpoints follow PostgreSQL's readiness
# with a short delay, so the Pod first waits until it answers.
postgres_pod() {
    local spec
    sync_runtime operator postgres-config
    spec=$(jq -cn --arg image "$postgres_image" --argjson base "$pod_security" --argjson security "$container_security" '$base + {
        containers: [{name: "provision", image: "docker.io/library/\($image)", imagePullPolicy: "IfNotPresent",
            command: (["sh", "-ec", "export PGHOST=postgres PGSSLMODE=verify-full PGSSLROOTCERT=/bootstrap/ca.crt PGUSER=postgres PGPASSWORD=\"$(cat /bootstrap/admin-password)\"; i=0; until pg_isready -q -t 2; do i=$((i + 1)); [ $i -lt 90 ] || exit 1; sleep 1; done; \"$@\"", "sh"] + $ARGS.positional),
            securityContext: $security,
            volumeMounts: [{name: "bootstrap", mountPath: "/bootstrap", readOnly: true}, {name: "config", mountPath: "/etc/fp", readOnly: true},
                           {name: "tmp", mountPath: "/tmp"}]}],
        volumes: [{name: "bootstrap", secret: {secretName: "operator-runtime", defaultMode: 288}},
                  {name: "config", secret: {secretName: "postgres-config-runtime", defaultMode: 288}},
                  {name: "tmp", emptyDir: {medium: "Memory", sizeLimit: "16Mi"}}]}' --args -- "$@")
    run_pod "$spec" >/dev/null
}
provision() {
    local service
    for service in "$@"; do
        postgres_pod sh /etc/fp/provision-db.sh "$service" "/bootstrap/$service-migration-password" "/bootstrap/$service-runtime-password"
    done
}
# Creates fp_provisioner, which can create databases and roles but is not the administrator (PRD 0031 D-1).
provision_provisioner() { postgres_pod sh /etc/fp/provision-provisioner.sh /bootstrap/provisioner-password; }

# Runs a helper Pod (PostgreSQL's image, which has tar) with claim CLAIM at /data until stop_helper deletes it.
start_helper() {
    local pod=$1 claim=$2 read_only=$3
    ns delete pod "$pod" --ignore-not-found --wait=true >/dev/null
    jq -n --arg pod "$pod" --arg image "docker.io/library/$postgres_image" --arg claim "$claim" --argjson ro "$read_only" \
        --arg owner "$FP_INSTALLATION" \
        --argjson base "$pod_security" --argjson security "$container_security" '{apiVersion: "v1", kind: "Pod",
        metadata: {name: $pod, labels: {"app.kubernetes.io/name": "operator", "app.kubernetes.io/part-of": "fuzzypeanut",
                                        "fuzzypeanut.io/installation": $owner}},
        spec: ($base + {restartPolicy: "Never", containers: [{name: "helper", image: $image, imagePullPolicy: "IfNotPresent",
            command: ["sleep", "86400"], securityContext: $security,
            volumeMounts: [{name: "data", mountPath: "/data", readOnly: $ro}, {name: "tmp", mountPath: "/tmp"}]}],
            volumes: [{name: "data", persistentVolumeClaim: {claimName: $claim}}, {name: "tmp", emptyDir: {}}]})}' | ns create -f - >/dev/null
    pod_ready "$pod" 600
}
# Waits until helper POD is ready, for at most SECONDS, and says what it waits for: a full or slow node, or an image.
pod_ready() {
    local pod=$1 limit=$2 began=$SECONDS told=0 seconds reason=
    while true; do
        reason=$(ns get pod "$pod" -o json | jq -r '
            if any(.status.conditions[]?; .type == "Ready" and .status == "True") then "ready" else
                ([.status.containerStatuses[]?.state | (.waiting, .terminated) // empty | "\(.reason) \(.message // "")"]
                 + [.status.conditions[]? | select(.type == "PodScheduled" and .status != "True") | "\(.reason): \(.message // "")"])[0]
                // "not started" end') || reason='the cluster does not answer'
        [[ "$reason" != ready ]] || return 0
        seconds=$((SECONDS - began))
        ((seconds < limit)) || fail "The Pod $pod did not start within $limit s: $reason"
        if ((seconds >= told + 10)); then
            told=$seconds
            say "Waiting for the Pod $pod since $seconds s: $reason" >&2
        fi
        sleep 1
    done
}
stop_helper() { ns delete pod "$1" --wait=false >/dev/null 2>&1 || true; }

# Copies new package blobs to the claim the Registry and the workspace Gateway read.
secure_packages() {
    start_helper fp-packages packages false
    docker run --rm --network none -v "$FP_SECRETS_DIR/packages:/packages:ro" --entrypoint sh "$postgres_image" -ec \
        'cd /packages && find . -path "./.incoming.*" -prune -o -type f -print | tar -cf - -T -' |
        ns exec -i fp-packages -- tar -xf - -C /data --skip-old-files --no-same-owner --no-same-permissions
    stop_helper fp-packages
}
# Copies the local directory sources (FP_HOME/runtime/sources/NAME) into the claim the fetcher reads as
# file:///sources/NAME/. Blobs are named by digest; each index replaces the earlier one.
secure_sources() {
    start_helper fp-sources sources false
    docker run --rm --network none -v "$FP_SECRETS_DIR/sources:/sources:ro" --entrypoint sh "$postgres_image" -ec \
        'cd /sources && find . -mindepth 1 -name ".*" -prune -o -type f -print | tar -cf - -T -' |
        ns exec -i fp-sources -- sh -ec 'umask 027; tar -xf - -C /data --no-same-owner --no-same-permissions'
    stop_helper fp-sources
}

database_exists() {
    local claims
    claims=$(kubectl -n "$namespace" get persistentvolumeclaims -o name) || return 0
    grep -qxF persistentvolumeclaim/data-postgres-0 <<<"$claims"
}
# Whether PostgreSQL is scaled up, ready or not. If that cannot be told, it counts as running, so that nobody stops it.
database_running() {
    local replicas
    replicas=$(ns get statefulset postgres --ignore-not-found -o jsonpath='{.spec.replicas}' 2>/dev/null) || return 0
    [[ "$replicas" == [1-9]* ]]
}
database_stop() { ns scale statefulset/postgres --replicas=0 >/dev/null; }
database_up() {
    local answer
    if answer=$(helm status fuzzypeanut -n "$namespace" 2>&1 >/dev/null); then
        ns scale statefulset/postgres --replicas=1 >/dev/null
    elif [[ "$answer" == *'release: not found'* ]]; then
        ensure_cluster
        release false
    else
        # On a running installation, release false would remove the platform.
        fail "Helm cannot say whether the release fuzzypeanut exists: $answer"
    fi
    say "Waiting for the PostgreSQL StatefulSet" >&2
    ns rollout status statefulset/postgres --timeout=10m >/dev/null
}

start_platform() {
    say 'Starting the platform on Kubernetes'
    keep_data_mark
    renew_due_certificates stop
    ensure_cluster
    upgrade_sign_in_policy
    approve_inputs
    # As in suite.sh: Identity's, fp_auth's and the Registry's Audit writer keys (existing keys stay) and Audit's
    # trust in them.
    configure audit-writers
    # As in suite.sh: Authorization's trust in the controller, which binds each workload it enrolls to its plugin for
    # the sharing directory (issue #125).
    configure authorization-controller
    # As in suite.sh: the Registry's key for reporting what happens to a plugin's permissions (PRD 0102).
    configure permission-events
    configure settings-gateway
    configure services-gateway
    announce_certificates
    # Every start reloads each service's Secret, so files changed while it was stopped take effect.
    sync_secrets
    # The node may have collected stopped services during a restore or while
    # the suite was offline. Each workload rechecks its own approved image.
    import_images platform
    database_up
    if ! done_stage audit-writers-registry; then
        # Audit accepts a writer only for a key admitted in its own database as well as listed in its trust.
        # Admission is idempotent, so an installation that admitted the first two keys admits them again.
        local key
        for key in owner-identity owner-auth owner-registry-audit; do
            operator audit audit workload-key admit installer "$key" "/bootstrap/$key.pub" >/dev/null
        done
        mark audit-writers-registry
    fi
    # Authorization writes the records about grants between applications (PRD 0100) since a later release.
    if ! done_stage audit-writers-authorization; then
        operator audit audit workload-key admit installer owner-authorization-audit /bootstrap/owner-authorization-audit.pub >/dev/null
        mark audit-writers-authorization
    fi
    if ! done_stage audit-settings-history; then
        operator audit audit workload-key admit installer owner-app /bootstrap/owner-app.pub >/dev/null
        mark audit-settings-history
    fi
    if ! done_stage authorization-controller; then
        operator authorization authorization workload-key admit installer owner-controller /bootstrap/owner-controller.pub >/dev/null
        mark authorization-controller
    fi
    if ! done_stage services-gateway; then
        operator authorization authorization workload-key admit installer owner-services /bootstrap/owner-services.pub >/dev/null
        mark services-gateway
    fi
    if ! done_stage permission-events; then
        operator authorization authorization workload-key admit installer owner-registry-authorization \
            /bootstrap/owner-registry-authorization.pub >/dev/null
        mark permission-events
    fi
    release true
    ns scale deployment "${deployments[@]}" --replicas=1 >/dev/null
    ns rollout restart deployment "${deployments[@]}" >/dev/null
    say "Waiting for the platform rollout" >&2
    local deployment
    for deployment in "${deployments[@]}"; do ns rollout status "deployment/$deployment" --timeout=10m >/dev/null; done
    hold_repairs
    platform_ready
}
# Identity, Authorization and both sign-in services answer /health/ready from inside the platform namespace within
# SECONDS (suite.sh, ready_check).
platform_ready() {
    local spec pull=IfNotPresent
    sync_runtime operator
    # Between checks the helper has no running Pod to protect its image.
    if [[ "$fp_source" == release ]]; then
        release_node_python "$(architecture)"
        pull=Never
    fi
    spec=$(jq -cn --arg image "docker.io/library/$python_image" --arg pull "$pull" \
        --arg script "$ready_check" --argjson base "$pod_security" \
        --argjson security "$container_security" --arg seconds "${1:-180}" '$base + {
        containers: [{name: "ready", image: $image, imagePullPolicy: $pull, securityContext: $security,
            command: ["python", "-B", "-c", $script, "/bootstrap/ca.crt", $seconds, "identity", "authorization", $ARGS.positional[]],
            volumeMounts: [{name: "bootstrap", mountPath: "/bootstrap", readOnly: true}]}],
        volumes: [{name: "bootstrap", secret: {secretName: "operator-runtime", defaultMode: 288}}]}' --args -- "${auth_services[@]}")
    run_pod "$spec" >/dev/null || fail 'Identity, Authorization or a sign-in service is not ready. See suite.sh status.'
}
# Stops every writer, keeping every object and claim: the controllers first, so that none restarts an application,
# then the applications, then the platform, object storage and PostgreSQL. An update migrates the Registry's database and
# starts the new release after this, so no controller of the old release may be left.
quiesce() {
    release_owned || return 0
    stop_applications
    platform_stop
}
approve_inputs() { configure approvals "$FP_ORGANIZATION"; }
platform_restart() {
    local services=("$@") service
    ((${#services[@]})) || services=("${deployments[@]}")
    # The fetcher runs with the Registry's runtime Secret.
    sync_runtime "${services[@]/#fetcher/registry}"
    ns rollout restart "${services[@]/#/deployment/}" >/dev/null
    for service in "${services[@]}"; do ns rollout status "deployment/$service" --timeout=10m >/dev/null; done
}
platform_stop() { scale_down app.kubernetes.io/part-of=fuzzypeanut; }
# Ends every Pod of the workloads that SELECTOR matches. During a restore only PostgreSQL and storage exist, and
# kubectl scale fails if it finds nothing.
scale_down() {
    local found
    found=$(ns get deployments,statefulsets -l "$1" -o name)
    # shellcheck disable=SC2086
    [[ -z "$found" ]] || ns scale $found --replicas=0 >/dev/null
    ns wait --for=delete pod -l "$1" --timeout=5m >/dev/null 2>&1 || true
}
# Names this build's image of APP in the node under REFERENCE (default: the platform manifest its source entry
# publishes), the digest reference the controller's Deployment runs (decision Q5). Only a digest of this build, its
# image index or one of that index's manifests, is ever named, so the node never runs an image under another's digest.
prepare_image() {
    local app=$1 reference=${2:-} tag=${3:-$FP_SUITE_TAG} entry="$FP_SECRETS_DIR/operator/source-entries/$1.json" built target
    # A stopped Pod no longer protects its image from node garbage collection.
    # On update its approved digest can belong to the previous release.
    if [[ "$fp_source" == release ]]; then
        if [[ -n "$reference" ]]; then
            release_node_load "$(node_reference "$reference")" "${reference%@*}" "${reference#*@}" "$(architecture)"
        else
            release_node_applications "$(architecture)" "$FP_SECRETS_DIR/sources/official/index.json" "org.fuzzypeanut.$app"
        fi
        return
    fi
    if [[ -z "$reference" ]]; then
        [[ -f "$entry" ]] || return 0
        reference=$(jq -er --arg arch "$(architecture)" '.version.images[0] | "\(.repository)@\(.platforms[$arch])"' "$entry")
    fi
    # An unchanged signed package can predate this platform build. Load its original
    # local image when available. The digest comparison below still decides whether
    # it can be named for the requested workload.
    if [[ -f "$entry" ]]; then
        local signed_image signed_tag
        signed_image=$(jq -r --arg arch "$(architecture)" --arg ref "$reference" '
            .version.images[0] | select((.repository + "@" + .platforms[$arch]) == $ref) |
            .repository + "@" + .index.digest' "$entry")
        if [[ -n "$signed_image" ]]; then
            signed_tag=$(docker image inspect "$signed_image" --format '{{range .RepoTags}}{{println .}}{{end}}' 2>/dev/null |
                awk -F: -v name="fuzzypeanut-$app" '$1 == name && NF == 2 && !found++ {print $2}') || signed_tag=
            if [[ -n "$signed_tag" ]]; then tag=$signed_tag; fi
        fi
    fi
    built="docker.io/library/fuzzypeanut-$app:$tag"
    target=$(node_ctr images ls "name==$built" | awk 'NR == 2 {print $3}')
    if [[ -z "$target" ]]; then
        docker save "fuzzypeanut-$app:$tag" | node_ctr images import - >/dev/null
        target=$(node_ctr images ls "name==$built" | awk 'NR == 2 {print $3}')
        [[ -n "$target" ]] || fail "The node could not load $app from $tag."
    fi
    if [[ "${reference##*@}" == "$target" ]] ||
        node_ctr content get "$target" | jq -e --arg digest "${reference##*@}" '[.manifests[]?.digest] | index($digest)' >/dev/null; then
        node_ctr images tag --force "$built" "$(node_reference "$reference")" >/dev/null
    fi
}
# The fully qualified name the kubelet looks up for REFERENCE.
node_reference() {
    local name=${1#docker.io/}
    [[ "${name%%/*}" == *[.:]* && "$name" == */* ]] && { printf '%s' "$1"; return; }
    [[ "${name%%@*}" == */* ]] || name="library/$name"
    printf 'docker.io/%s' "$name"
}
# The controller records a workload running only when its Pod is ready, which comes after reconcile creates it; once
# it is, reconcile again so the Registry sees it running (activation and routing require that).
observe_running() {
    workload_ready "$1" "${@:4}" && reconcile_connected "$2" "$3"
}
# Stops every workload of this installation; reconcile creates them again from their approved definitions, and the
# controller enrolls each anew.
stop_applications() {
    local controllers='app.kubernetes.io/name in (controller,activator)' found
    # The controllers first, as in suite.sh. The wait also fails when no Pod is there any more; therefore the Pods are
    # counted. A Pod that ended is kept as a record and runs nothing.
    scale_down "$controllers"
    found=$(ns get pods -l "$controllers" --field-selector 'status.phase!=Failed,status.phase!=Succeeded' -o name) ||
        fail 'Kubernetes cannot say whether the controllers have stopped. Check that the cluster answers, then run the command again.'
    [[ -z "$found" ]] || fail "The controllers have not stopped: ${found//$'\n'/, }. See why with kubectl -n $namespace describe, then run the command again."
    kubectl -n "$workloads" delete deployment -l "$owned=$FP_INSTALLATION" --wait=true --ignore-not-found >/dev/null
}
platform_logs() {
    local service
    for service in "$@"; do ns logs "deployment/$service" --tail 30 >&2 || true; done
}
# What exists only in the cluster: the controller's generated secrets (fp-generated-*), such as Mail's sealing key and
# plugins' administrator secrets, and the package store the fetcher fills. A backup carries both, and a restore
# writes them back before the platform starts.
archive_cluster() {
    kubectl -n "$workloads" get secrets -l "fuzzypeanut.io/enrolled-by=controller,$owned=$FP_INSTALLATION" -o json |
        jq -c '[.items[] | select(.metadata.name | startswith("fp-generated-")) | {name: .metadata.name, data}]' \
        >"$1/generated-secrets.json"
}
archive_packages() {
    start_helper fp-packages packages true
    ns exec fp-packages -- sh -ec 'cd /data && find . -mindepth 1 | tar -czf - --no-recursion -T -' >"$1/packages.tar.gz"
    stop_helper fp-packages
}
restore_cluster() {
    if [[ -f "$1/packages.tar.gz" ]]; then
        start_helper fp-packages packages false
        ns exec -i fp-packages -- sh -ec 'umask 027; tar -xzf - -C /data --no-same-owner --no-same-permissions' \
            <"$1/packages.tar.gz"
        stop_helper fp-packages
    fi
    [[ -f "$1/generated-secrets.json" ]] && jq -e 'length > 0' "$1/generated-secrets.json" >/dev/null || return 0
    jq -c --arg owner "$FP_INSTALLATION" --arg space "$workloads" '{apiVersion: "v1", kind: "List", items: [.[] |
        {apiVersion: "v1", kind: "Secret", type: "Opaque", data, metadata: {name, namespace: $space,
         labels: {"fuzzypeanut.io/enrolled-by": "controller", "fuzzypeanut.io/installation": $owner}}}]}' \
        "$1/generated-secrets.json" |
        kubectl apply --server-side --force-conflicts --field-manager fuzzypeanut-installer -f - >/dev/null
}
workload_ready() {
    local deployment=deployment/$1
    shift
    # A collection can happen between naming the image and the Pod taking it.
    # Recheck the very same approval once, without submitting another request.
    if (( $# )); then
        kubectl -n "$workloads" rollout status "$deployment" --timeout=10s >/dev/null 2>&1 && return 0
        prepare_image "$@" || return
    fi
    kubectl -n "$workloads" rollout status "$deployment" --timeout=120s >/dev/null
}
# Returns when the Pod has ended too, as docker stop does. Until then the Gateway could send requests to it over an open
# connection, and it refuses them because its identity has been replaced.
stop_workload() {
    local fence host request expected actual
    [[ -f "$state/workload-$1" ]] || return 0
    { read -r fence; read -r host; read -r request; } <"$state/workload-$1"
    expected=$(printf '%s' "$FP_ORGANIZATION/$request/$fence" | sha256sum | cut -c1-32)
    actual=$(kubectl -n "$workloads" get deployment "$host" -o jsonpath='{.metadata.labels.fuzzypeanut\.io/execution}' 2>/dev/null || true)
    if [[ "$actual" == "$expected" ]]; then
        kubectl -n "$workloads" delete deployment "$host" --cascade=foreground --wait=true --timeout=2m >/dev/null ||
            fail "The old Pod of ${1^} has not ended. The change is saved. Run the same command again."
    fi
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
    # Every workload of the installation, including plugins installed in the Administrative Shell.
    kubectl -n "$workloads" get deployments -l "$owned=$FP_INSTALLATION"
}

# Forwards both Shells to FP_BIND until interrupted. kubectl runs as the background job itself, not inside the
# kubectl() function's subshell, so stopping the job stops the forward and frees its port. (the ClusterIP default keeps them inside the cluster).
forward() {
    local pids=()
    env KUBECONFIG="$FP_KUBECONFIG" kubectl --context "$FP_KUBE_CONTEXT" -n "$namespace" port-forward --address "$FP_BIND" \
        service/app "$FP_APP_PORT:$FP_APP_PORT" >/dev/null & pids+=($!)
    env KUBECONFIG="$FP_KUBECONFIG" kubectl --context "$FP_KUBE_CONTEXT" -n "$namespace" port-forward --address "$FP_BIND" \
        service/admin "$FP_ADMIN_PORT:$FP_ADMIN_PORT" >/dev/null & pids+=($!)
    # When one ends, the other must end too and free its port. The local list is gone by then, so the trap names them.
    trap "kill ${pids[*]} 2>/dev/null || true" EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM
    echo "Forwarding https://$FP_APP_HOST:$FP_APP_PORT and https://$FP_ADMIN_HOST:$FP_ADMIN_PORT on $FP_BIND; Ctrl-C stops."
    wait -n "${pids[@]}"
}
eval "compose_$(declare -f check_shells)"
check_shells() {
    local pids=() status=0 name
    if [[ "$(exposure)" == ClusterIP ]] && ! curl -sk --max-time 2 -o /dev/null "https://127.0.0.1:$FP_APP_PORT/"; then
        for name in app admin; do
            (
                # Left behind, a port-forward must not keep the hold on the controller's repairs.
                [[ -z "$repair_hold" ]] || exec {repair_hold}>&-
                if [[ $name == app ]]; then port=$FP_APP_PORT; else port=$FP_ADMIN_PORT; fi
                exec env KUBECONFIG="$FP_KUBECONFIG" kubectl --context "$FP_KUBE_CONTEXT" -n "$namespace" port-forward \
                    --address 127.0.0.1 "service/$name" "$port:$port" >/dev/null
            ) & pids+=($!)
        done
        sleep 3
        ( compose_check_shells 127.0.0.1 ) || status=$?
        kill "${pids[@]}" 2>/dev/null || true
        return "$status"
    fi
    compose_check_shells
}

dump_database() { ns exec -i statefulset/postgres -- bash -c "$dump_script" bash "$dump_kept"; }
load_database() {
    ns exec -i statefulset/postgres -- sh -ec \
        'export PGPASSWORD="$(cat /run/fp/admin-password)"; exec psql -X -q -v ON_ERROR_STOP=0 -U postgres -d postgres'
}
query_registry() {
    ns exec statefulset/postgres -- sh -ec 'export PGPASSWORD="$(cat /run/fp/admin-password)"
        exec psql -X -v ON_ERROR_STOP=1 -U postgres -d "$2" -Atc "$1"' sh "$1" "${2:-fp_registry}" </dev/null
}
# The helper stays from the first copy to the second (start_controllers removes it).
prepare_objects() { start_helper fp-objects storage-data true; }
in_objects() {
    local script=$1
    shift
    ns exec -i fp-objects -- bash -euo pipefail -c "$script" bash "$@"
}

# Pausing for a backup (suite.sh). Kubernetes cannot pause a Pod, but the node's containerd can pause its containers.
# Prints "CONTAINER STATUS" for this installation's Pods, except PostgreSQL and the helpers that make the copies.
writers() {
    local pods deployments tasks
    pods=$(ns get pods -l app.kubernetes.io/part-of=fuzzypeanut -o json) || return
    deployments=$(kubectl -n "$workloads" get deployments -l "$owned=$FP_INSTALLATION" -o json) || return
    tasks=$(node_ctr tasks ls </dev/null) || return
    # The Pods of applications carry only the label their Deployment selects; those of migrations name the installation.
    kubectl -n "$workloads" get pods -o json | jq -r --arg owned "$owned" --arg owner "$FP_INSTALLATION" \
        --slurpfile platform <(printf '%s' "$pods") --slurpfile deployments <(printf '%s' "$deployments") '
        [$deployments[0].items[].spec.selector.matchLabels] as $selectors
        | ($platform[0].items[] | select(.metadata.labels["app.kubernetes.io/name"] != "postgres"
                and (.metadata.name | IN("fp-objects", "fp-packages", "fp-sources") | not))),
          (.items[] | .metadata.labels as $labels | select($labels[$owned] == $owner
                or any($selectors[]; to_entries | all(.value == $labels[.key]))))
        | (.status.containerStatuses, .status.initContainerStatuses)[]? | .containerID // empty | sub("^containerd://"; "")' |
        awk 'NR == FNR { status[$1] = $3; next } $1 in status { print $1, status[$1] }' <(printf '%s\n' "$tasks") - | sort -u
}
running_writers() { writers | awk '$2 == "RUNNING" { print $1 }'; }
writer_states() { writers; }
migrating() {
    [[ -n "$(kubectl -n "$workloads" get pods -l "fuzzypeanut.io/migration,$owned=$FP_INSTALLATION" -o json |
        jq -r '.items[] | select(.status.phase | IN("Succeeded", "Failed") | not) | .metadata.name')" ]]
}
running_controllers() {
    ns get deployments -l 'app.kubernetes.io/name in (controller,activator)' -o json |
        jq -r '.items[] | select(.spec.replicas > 0) | "\(.metadata.name) \(.spec.replicas)"'
}
stop_controllers() {
    [[ -n "$stopped_controllers" ]] || return 0
    say 'Waiting until the controllers have stopped' >&2
    ns scale deployment -l 'app.kubernetes.io/name in (controller,activator)' --replicas=0 >/dev/null
    ns wait --for=delete pod -l 'app.kubernetes.io/name in (controller,activator)' --timeout=5m >/dev/null
}
start_controllers() {
    local name replicas status=0
    stop_helper fp-objects
    while read -r name replicas <&3; do
        [[ -z "$name" ]] || ns scale "deployment/$name" "--replicas=$replicas" >/dev/null || status=1
    done 3<<<"$stopped_controllers"
    return "$status"
}
# node_tasks ACTION CONTAINERS...: pause or resume, all at once.
node_tasks() {
    local action=$1 container started=()
    shift
    for container in "$@"; do
        node_ctr tasks "$action" "$container" </dev/null >/dev/null 2>&1 &
        started+=("$!")
    done
    wait "${started[@]}" || true
}
paused_tasks=()
pause_writers() {
    local listed running
    for _ in $(seq 1 10); do
        listed=$(running_writers)
        [[ -n "$listed" ]] || return 0
        mapfile -t running <<<"$listed"
        paused_tasks+=("${running[@]}")
        node_tasks pause "${running[@]}"
    done
    fail 'Not every service could be paused, so no consistent backup is possible now. Run backup again.'
}
# Resumes what this run paused, which needs only the node, or else (start) whatever is found paused.
unpause_writers() {
    local listed attempt paused
    for attempt in $(seq 1 30); do
        if ((${#paused_tasks[@]})); then
            listed=$(node_ctr tasks ls </dev/null | awk 'NR == FNR { ours[$1]; next } $1 in ours { print $1, $3 }' \
                <(printf '%s\n' "${paused_tasks[@]}") -)
        else
            listed=$(writers)
        fi && {
            mapfile -t paused < <(awk '$2 ~ /^PAUS/ { print $1 }' <<<"$listed")
            ((${#paused[@]})) || return 0
            node_tasks resume "${paused[@]}"
        }
        ((attempt < 3)) || sleep 1
    done
    return 1
}
# Restores the object store from BACKUP, as on Compose.
restore_objects() {
    # The restored state names Secrets of the cluster it was backed up from; create every Secret afresh.
    rm -f "$state"/.synced-* "$home"/.rendered-*
    ensure_cluster
    release false
    ns scale deployment/storage --replicas=0 >/dev/null
    start_helper fp-objects storage-data false
    # The helper may not change the claim's root, whose mode and time the archive's ./ entry carries, so the archive
    # is extracted into a directory the helper creates and its entries are then moved to the root.
    ns exec fp-objects -- sh -ec 'rm -rf /data/.restore; mkdir /data/.restore'
    unpack_objects "$1" /data/.restore --no-same-owner --no-same-permissions -m
    ns exec fp-objects -- sh -ec 'find /data/.restore -mindepth 1 -maxdepth 1 -exec mv -t /data {} +
        rmdir /data/.restore'
    stop_helper fp-objects
    ns scale deployment/storage --replicas=1 >/dev/null
}
# Deletes the KINDS in namespace SPACE that carry this installation's label, and waits until they and their Pods are gone.
delete_owned() {
    kubectl -n "$1" delete "$2" -l "$owned=$FP_INSTALLATION" --cascade=foreground --wait=true --ignore-not-found >/dev/null
}
# Whether this installation's release exists. A release of any other installation stops before anything changes. If Helm
# cannot tell, the command stops too: "no" would leave a running release running under an update.
release_owned() {
    local owner answer
    if ! answer=$(helm status fuzzypeanut -n "$namespace" 2>&1 >/dev/null); then
        [[ "$answer" == *'release: not found'* ]] ||
            fail "Helm cannot say whether the release fuzzypeanut exists, so nothing was stopped: $answer
Check that the cluster answers (helm status fuzzypeanut -n $namespace, kubectl get nodes) and that your access to it is still valid. Then run the same command again. An update first returns to the earlier release and then asks you to run it once more."
        return 1
    fi
    owner=$(helm get values fuzzypeanut -n "$namespace" -o json | jq -r '.installation // ""')
    [[ "$owner" == "$FP_INSTALLATION" ]] ||
        fail "The release fuzzypeanut in $namespace belongs to another installation (${owner:-unlabelled}). Nothing was changed."
}
# Removes this installation's release, workloads and operator Pods; its claims and Secrets stay.
teardown() {
    local release=0
    release_owned && release=1
    stop_applications
    if ((release)); then helm uninstall fuzzypeanut -n "$namespace" --cascade foreground --wait >/dev/null; fi
    delete_owned "$workloads" deployment,service,networkpolicy
    delete_owned "$namespace" pod
}
# Removes this installation's PostgreSQL, object and package claims before a restore, once teardown has stopped them.
reset_data() {
    delete_owned "$namespace" persistentvolumeclaim
    rm -f "$state"/.synced-* "$home"/.rendered-*
}
# Deletes namespace SPACE if this installation created it and nothing it does not own is left in it.
remove_namespace() {
    local owner foreign
    owner=$(owner_of "namespace/$1") || return 0
    if [[ "$owner" != "$FP_INSTALLATION" ]]; then
        echo "Kept namespace $1: this installation did not create it."
        return
    fi
    foreign=$(kubectl -n "$1" get deployments,statefulsets,daemonsets,replicasets,jobs,cronjobs,pods,services,persistentvolumeclaims,secrets,configmaps,networkpolicies,serviceaccounts,roles,rolebindings \
        -o name | grep -vx -e configmap/kube-root-ca.crt -e serviceaccount/default || true)
    if [[ -n "$foreign" ]]; then
        echo "Kept namespace $1: it holds objects this installation does not own: $(tr '\n' ' ' <<<"$foreign")"
        return
    fi
    kubectl delete namespace "$1" --wait=true >/dev/null
}
remove_installation() {
    [[ "${1:-}" != --delete-data ]] || [[ -f "$settings" && "$home" != "$HOME" && "$home" != / ]] ||
        fail "$home does not look like an installation directory."
    teardown
    if [[ "${1:-}" == --delete-data ]]; then
        reset_data
        delete_owned "$namespace" secret
        delete_owned "$workloads" secret
        remove_namespace "$workloads"
        remove_namespace "$namespace"
        # The admission policy guards every connected-workload namespace; it stays while any is left.
        if [[ "$(owner_of validatingadmissionpolicy/fp-connected-workloads || true)" == "$FP_INSTALLATION" ]] &&
            [[ -z "$(kubectl get namespace -l fuzzypeanut.io/connected-workloads=true -o name)" ]]; then
            kubectl delete -f "$admission" --ignore-not-found >/dev/null
        fi
        docker run --rm --network none -v "$(dirname "$home"):/parent" --entrypoint sh "$postgres_image" -ec \
            'rm -rf "/parent/$1"' sh "$(basename "$home")"
        echo 'Removed the installation and deleted all of its data.'
    else
        echo "Removed the release. Data is retained in its persistent volume claims and $home; start resumes it."
    fi
}
