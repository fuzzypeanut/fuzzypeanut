#!/usr/bin/env bash
# Sourced only by the disposable purge fixture.
prepare_purge_fixture() {
    mkdir "$root/owner"
    docker run --rm --network none -v "$root/owner:/owner" -v "$FP_SECRETS_DIR/client:/fixture:ro" \
        -v "$PWD/components/deploy/data-owner/purge.sh:/purge.sh:ro" \
        -v "$PWD/components/deployment-controller/tests/purge_worker.sh:/worker.sh:ro" \
        --entrypoint sh "$postgres" -ec 'umask 077
            openssl rand -hex 32 >/owner/password
            cp /fixture/ca.crt /owner/ca.crt
            cp /fixture/second-runtime /owner/runtime
            cp /purge.sh /worker.sh /owner/
            chown -R 999:999 /owner'
    compose exec -T postgres sh -ec 'export PGUSER=postgres PGPASSWORD="$(cat /run/fp/admin-password)"
        psql -X -v ON_ERROR_STOP=1 -d fp_lifecycle_app' <<SQL
SET log_statement = none;
SET log_min_error_statement = panic;
CREATE ROLE fp_fixture_purge LOGIN PASSWORD '$(docker run --rm --network none --user 999:999 -v "$root/owner:/owner:ro" --entrypoint cat "$postgres" /owner/password)';
GRANT CONNECT ON DATABASE fp_lifecycle_app TO fp_fixture_purge;
SQL
    compose exec -T postgres sh -ec 'export PGUSER=fp_lifecycle_app_migration PGPASSWORD="$(cat /fixture/second-migration)"
        psql -X -v ON_ERROR_STOP=1 -d fp_lifecycle_app' <components/deploy/data-owner/retained-store.sql
    compose exec -T postgres sh -ec 'export PGUSER=fp_lifecycle_app_migration PGPASSWORD="$(cat /fixture/second-migration)"
        psql -X -v ON_ERROR_STOP=1 -d fp_lifecycle_app
    ' <<SQL
GRANT USAGE ON SCHEMA fp_retained TO fp_fixture_purge;
GRANT EXECUTE ON FUNCTION fp_retained.purge(text,text,text,text) TO fp_fixture_purge;
INSERT INTO fp_retained.scope (organization,plugin,scope_id,held) VALUES
    ('org-live3','org.fuzzypeanut.calendar','initial-install',true),
    ('other-org','org.fuzzypeanut.calendar','initial-install',false),
    ('org-live3','other.plugin','initial-install',false),
    ('org-live3','org.fuzzypeanut.calendar','unrelated-scope',false);
INSERT INTO fp_retained.record SELECT organization,plugin,scope_id,'fixture','{}'::jsonb FROM fp_retained.scope;
SQL
}

purge_worker() {
    local step=$1 plan
    plan=$(jq -r . "$root/state/purge-plan-hash.json")
    if [[ "${FP_TEST_K3S:-0}" != 1 ]]; then
        docker run --rm --network "${project}_postgres" --user 999:999             -v "$root/owner:/owner:ro" \
            --entrypoint sh "$postgres" /owner/worker.sh "$step" "$plan"
        return
    fi
    purge_kube_worker "$step" "$plan"
}

purge_kube_worker() {
    local step=$1 plan=$2 node_db pod="owner-purge-$1"
    local db_image=postgres:18.7-trixie
    if [[ "$step" == deny ]]; then
        node_db=$(docker inspect "$(compose ps -q postgres)" --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}')
        docker save "$db_image" | docker exec -i "$node" ctr -n k8s.io images import - >/dev/null
        docker exec "$node" ctr -n k8s.io images tag --force "docker.io/library/$db_image" "docker.io/library/$postgres" >/dev/null
        kube apply -f - >&2 <<MANIFEST
apiVersion: v1
kind: Namespace
metadata:
  name: fp-data-maintenance
  labels: {pod-security.kubernetes.io/enforce: restricted}
---
apiVersion: v1
kind: Service
metadata: {name: postgres, namespace: fp-data-maintenance}
spec:
  ports:
  - {port: 5432}
---
apiVersion: discovery.k8s.io/v1
kind: EndpointSlice
metadata:
  name: fixture-postgres
  namespace: fp-data-maintenance
  labels: {kubernetes.io/service-name: postgres}
addressType: IPv4
ports:
- {port: 5432, protocol: TCP}
endpoints:
- addresses: ["$node_db"]
MANIFEST
        docker run --rm --network none --user 999:999 -v "$root/owner:/input:ro"             -v "$PWD/components/deploy/data-owner/purge.sh:/purge.sh:ro"             -v "$PWD/components/deployment-controller/tests/purge_worker.sh:/worker.sh:ro" "$python"             python -c 'import json,base64; from pathlib import Path
files={p.name:p for p in Path("/input").iterdir()} | {n:Path("/"+n) for n in ("worker.sh","purge.sh")}
print(json.dumps({"apiVersion":"v1","kind":"Secret","metadata":{"name":"owner","namespace":"fp-data-maintenance"},
    "data":{name:base64.b64encode(path.read_bytes()).decode() for name,path in files.items()}}))' |
            kube create -f - >&2
    fi
    kube create -f - >&2 <<MANIFEST
apiVersion: v1
kind: Pod
metadata: {name: $pod, namespace: fp-data-maintenance}
spec:
  restartPolicy: Never
  automountServiceAccountToken: false
  securityContext:
    runAsNonRoot: true
    runAsUser: 999
    runAsGroup: 999
    fsGroup: 999
    seccompProfile: {type: RuntimeDefault}
  containers:
  - name: purge
    image: $postgres
    imagePullPolicy: Never
    command: [sh, /owner/worker.sh]
    args: ["$step","$plan"]
    securityContext:
      allowPrivilegeEscalation: false
      readOnlyRootFilesystem: true
      capabilities: {drop: [ALL]}
    volumeMounts:
    - {name: owner, mountPath: /owner, readOnly: true}
    - {name: temporary, mountPath: /tmp}
  volumes:
  - name: owner
    secret: {secretName: owner}
  - name: temporary
    emptyDir: {}
MANIFEST
    local phase
    for _ in $(seq 1 45); do
        phase=$(kube -n fp-data-maintenance get pod "$pod" -o jsonpath='{.status.phase}')
        case "$phase" in Succeeded|Failed) break ;; esac
        sleep 1
    done
    kube -n fp-data-maintenance logs "$pod"
    test "$phase" = Succeeded
}
