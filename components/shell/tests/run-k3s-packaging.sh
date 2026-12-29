#!/usr/bin/env bash
# Disposable restricted K3s packaging test. Identity and lifecycle conformance use the browser runner.
set -euo pipefail
root=$(mktemp -d /tmp/fp-shell-k3s.XXXXXXXX)
node="fp-shell-k3s-$(basename "$root" | cut -d . -f 2 | tr '[:upper:]' '[:lower:]')"
shell_image=${FP_TEST_SHELL_IMAGE:-fuzzypeanut-shell:prd0004-current}
carddav=false
if [[ "${FP_TEST_CARDDAV:-0}" == 1 ]]; then carddav=true; fi
cluster=rancher/k3s@sha256:2074403abe1bded11ef3dde09d457e13be8e0b64c218b1c4f8269b4565cfbc65
helm=alpine/helm@sha256:a3b9d617c0c30a6c488cebb429c4ba83995a26dc2184599af5fd408a361b2e67
postgres=postgres@sha256:6ffe8a1f493d046f17c6ba72238347d9b9c63bf90d1dd385ecee394942eaf8bc
python=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
kube() { docker exec -i "$node" kubectl "$@"; }
cleanup() {
    docker rm -fv "$node" >/dev/null 2>&1 || true
    docker network rm "$node" >/dev/null 2>&1 || true
    rm -rf "$root"
}
trap cleanup EXIT
docker network create "$node" >/dev/null
docker run -d --privileged --restart on-failure:3 --name "$node" --network "$node" "$cluster" server \
    --disable traefik --disable servicelb --disable metrics-server >/dev/null
for _ in $(seq 1 60); do
    kube get node -o name 2>/dev/null | grep -q '^node/' && break
    sleep 1
done
kube wait --for=condition=Ready nodes --all --timeout=120s
for _ in $(seq 1 60); do
    kube -n kube-system get deployment coredns -o name >/dev/null 2>&1 && break
    sleep 1
done
kube -n kube-system rollout status deployment/coredns --timeout=120s
docker update --restart=no "$node" >/dev/null # A crash after the start must fail the test.
echo "K3s restarts during the start: $(docker inspect --format '{{.RestartCount}}' "$node")"
kube create namespace fp-shell
kube label namespace fp-shell pod-security.kubernetes.io/enforce=restricted
docker save "$shell_image" "$python" | docker exec -i "$node" ctr -n k8s.io images import - >/dev/null
shell_digest=$(docker exec "$node" ctr -n k8s.io images list "name==docker.io/library/$shell_image" |
    awk 'NR==2 {print $3}')
[[ "$shell_digest" =~ ^sha256:[0-9a-f]{64}$ ]]
docker exec "$node" ctr -n k8s.io images tag "docker.io/library/$shell_image" "docker.io/library/fp-shell@$shell_digest"
docker run --rm --network none -u "$(id -u):$(id -g)" -v "$root:/out" --entrypoint sh "$postgres" -ec '
    umask 077
    openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=fp-client \
        -addext "subjectAltName=DNS:fp-client" -keyout /out/tls.key -out /out/tls.crt 2>/dev/null
    openssl genpkey -algorithm ED25519 -outform DER -out /out/fixture.der
    cp /out/tls.crt /out/ca.crt'
cat >"$root/gateway.json" <<'JSON'
{
  "publicOrigin":"https://fp-client:8443",
  "registry":{"origin":"https://registry:8443","caFile":"/run/fp/ca.crt"},
  "identity":{"origin":"https://identity:8443","caFile":"/run/fp/ca.crt"},
  "authorization":{"origin":"https://authorization:8443","caFile":"/run/fp/ca.crt"},
  "registryKey":{"issuer":"fixture","keyId":"default","privateKeyFile":"/run/fp/fixture.der"},
  "identityKey":{"issuer":"fixture","keyId":"default","privateKeyFile":"/run/fp/fixture.der"},
  "workloads":{}
}
JSON
docker cp "$root/." "$node:/tmp/"
kube -n fp-shell create secret generic runtime --from-file=/tmp/ca.crt --from-file=/tmp/tls.crt \
    --from-file=/tmp/tls.key --from-file=/tmp/gateway.json --from-file=/tmp/fixture.der
kube -n fp-shell apply -f - <<'YAML'
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: frontend
spec:
  accessModes: [ReadWriteOnce]
  resources:
    requests: {storage: 1Mi}
YAML
cat >"$root/values.yaml" <<YAML
image: docker.io/library/fp-shell@$shell_digest
runtimeSecret: runtime
frontendArtifactsClaim: frontend
carddavEnabled: $carddav
ingress:
  - from: [{podSelector: {matchLabels: {fixture: allowed}}}]
    ports: [{protocol: TCP, port: 8443}]
YAML
docker exec "$node" cat /etc/rancher/k3s/k3s.yaml >"$root/kubeconfig"
docker run --rm --network "container:$node" -v "$root:/fixture:ro" -v "$PWD/components/deploy/helm/shell:/chart:ro" \
    "$helm" install fp-client /chart -n fp-shell --kubeconfig /fixture/kubeconfig -f /fixture/values.yaml --wait --timeout 120s
for access in allowed denied; do
    kube -n fp-shell apply -f - <<YAML
apiVersion: v1
kind: Pod
metadata:
  name: probe-$access
  labels: {fixture: $access}
spec:
  restartPolicy: Never
  automountServiceAccountToken: false
  securityContext: {runAsNonRoot: true, runAsUser: 999, seccompProfile: {type: RuntimeDefault}}
  containers:
    - name: probe
      image: $python
      imagePullPolicy: IfNotPresent
      command: ["python", "-c", "import time; time.sleep(120)"]
      securityContext: {readOnlyRootFilesystem: true, allowPrivilegeEscalation: false, capabilities: {drop: [ALL]}}
      volumeMounts: [{name: ca, mountPath: /trust, readOnly: true}]
  volumes:
    - name: ca
      secret:
        secretName: runtime
        items: [{key: ca.crt, path: ca.crt}]
YAML
    kube -n fp-shell wait --for=condition=Ready "pod/probe-$access" --timeout=40s
    kube -n fp-shell exec -i "probe-$access" -- python - "$access" "$carddav" <<'PY'
import re
import ssl
import sys
from urllib.error import HTTPError, URLError
from urllib.request import urlopen

origin = "https://fp-client:8443"
tls = ssl.create_default_context(cafile="/trust/ca.crt")
if sys.argv[1] == "denied":
    try:
        urlopen(origin, context=tls, timeout=2)
    except TimeoutError:
        print("PASS unlabeled probe timed out under default-deny ingress")
    except URLError as exc:
        if not isinstance(exc.reason, (TimeoutError, ConnectionRefusedError)):
            raise
        print(f"PASS unlabeled probe denied by default ({type(exc.reason).__name__})")
    else:
        raise AssertionError("unauthorized ingress reached Shell")
    sys.exit()
with urlopen(origin, context=tls, timeout=3) as reply:
    assert reply.status == 200 and "frame-ancestors 'none'" in reply.headers["Content-Security-Policy"]
    asset = re.search(r'src="(/assets/[^"]+\.js)"', reply.read().decode()).group(1)
with urlopen(origin + asset, context=tls, timeout=3) as reply:
    assert reply.status == 200 and reply.headers["X-Content-Type-Options"] == "nosniff"
try:
    urlopen(origin + "/api/v1/session", context=tls, timeout=3)
except HTTPError as exc:
    assert exc.code == 401
else:
    raise AssertionError("anonymous session unexpectedly accepted")
print("PASS restricted K3s Shell serves HTTPS assets and rejects anonymous session reads")
try:
    urlopen(origin + "/.well-known/carddav", context=tls, timeout=3)
except HTTPError as exc:
    if sys.argv[2] == "true":
        assert exc.code == 401 and exc.url.endswith("/dav/carddav/") and exc.headers["WWW-Authenticate"].startswith("Basic ")
        print("PASS enabled CardDAV discovery redirects on HTTPS and challenges anonymous clients")
    else:
        assert exc.code == 404
        print("PASS disabled CardDAV discovery is unavailable")
else:
    raise AssertionError("anonymous CardDAV unexpectedly accepted")
PY
done
kube -n fp-shell exec probe-allowed -- python -c 'import ssl,urllib.request
with urllib.request.urlopen("https://fp-client:8443", context=ssl.create_default_context(cafile="/trust/ca.crt"), timeout=3) as reply:
    assert reply.status == 200
print("PASS authorized path remained available after the denial test")'
kube -n fp-shell get service fp-client -o jsonpath='{.spec.type}{"\n"}' | grep -x ClusterIP
