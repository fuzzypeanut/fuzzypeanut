set -eu
root=$(mktemp -d /tmp/fp-submission-registry.XXXXXXXX)
chmod 755 "$root"
project="fp-submit-test-$(basename "$root" | cut -d . -f 2 | tr '[:upper:]' '[:lower:]')"
export FP_SECRETS_DIR="$root/secrets"
mkdir "$FP_SECRETS_DIR" "$root/bin"
postgres=postgres@sha256:6ffe8a1f493d046f17c6ba72238347d9b9c63bf90d1dd385ecee394942eaf8bc
compose() { docker compose -p "$project" -f components/deploy/compose.yaml -f components/deploy/tests/compose.test.yaml -f components/gateway/tests/compose.commit-time.yaml "$@"; }
cleanup() {
 compose down --volumes >/dev/null 2>&1 || true
 docker run --rm --network none -v "$root:/fixture" --entrypoint sh "$postgres" -ec 'find /fixture -mindepth 1 -delete'
 rmdir "$root"
}
trap cleanup EXIT
components="registry deployment-controller identity authorization gateway"
if [ "${FP_TEST_CATALOG_ONLY:-0}" = 1 ]; then
 components=registry
 unset FP_TEST_HANDOFF FP_TEST_HANDOFF_CLIENT FP_TEST_READINESS FP_TEST_GATEWAY
 # Calls between applications (PRD 0100): the four services and signed packages, whose activation is a fixture.
 if [ "${FP_TEST_SERVICES:-0}" = 1 ]; then components="registry identity authorization gateway audit"
  # The Rust SDK's example services_peer: the applications use it instead of the Python SDK.
  if [ -n "${FP_TEST_SERVICES_PEER:-}" ]; then cp "$FP_TEST_SERVICES_PEER" "$root/bin/fp-services-peer"; fi
 fi
else
 export FP_TEST_HANDOFF=1 FP_TEST_HANDOFF_CLIENT=1 FP_TEST_READINESS=1 FP_TEST_GATEWAY=1
fi
for component in $components; do
 case "$component" in
   registry) image=${FP_TEST_REGISTRY_IMAGE:-fuzzypeanut-registry:prd0003-route-bound} ;;
   deployment-controller) image=fuzzypeanut-deployment-controller:prd0003-activation-bound ;;
   gateway) image=${FP_TEST_GATEWAY_IMAGE:-fuzzypeanut-gateway:prd0003} ;;
   authorization) image=${FP_TEST_AUTHORIZATION_IMAGE:-fuzzypeanut-authorization:prd0003-readiness-fixture} ;;
   audit) image=${FP_TEST_AUDIT_IMAGE:?Set FP_TEST_AUDIT_IMAGE to the Audit image under test} ;;
   identity) image=${FP_TEST_IDENTITY_IMAGE:-fuzzypeanut-identity:prd0003-readiness} ;;
 esac
 cid=$(docker create --pull never --network none "$image")
 docker cp "$cid:/usr/local/bin/fp-$component" "$root/bin/fp-$component"
 docker rm "$cid" >/dev/null
done
docker run --rm --network none -v "$FP_SECRETS_DIR:/fixtures" -v "$PWD/components/deploy/tests:/tests:ro" --entrypoint sh "$postgres" /tests/make-fixtures.sh
compose up -d --wait postgres
compose exec -T postgres sh -ec 'export PGUSER=postgres PGPASSWORD="$(cat /run/fp/admin-password)";
  sh /etc/fp/provision-db.sh registry /fixture/first-migration /fixture/first-runtime >/dev/null
  sh /etc/fp/provision-db.sh identity /fixture/second-migration /fixture/second-runtime >/dev/null
  sh /etc/fp/provision-db.sh authorization /fixture/third-migration /fixture/third-runtime >/dev/null
  sh /etc/fp/provision-db.sh audit /fixture/first-migration /fixture/first-runtime >/dev/null'
docker run --rm --network "${project}_postgres" --user 999:999 \
 -e FP_GATEWAY_WITHDRAW -e FP_GATEWAY_REPLICAS -e FP_TEST_RELEASE_CHANGE -e FP_TEST_UNINSTALL -e FP_TEST_RELEASE_TRANSITION -e FP_TEST_CATALOG=1 -e FP_TEST_HANDOFF -e FP_TEST_HANDOFF_CLIENT -e FP_TEST_READINESS -e FP_TEST_GATEWAY -e FP_TEST_SERVICES \
 -v "$root/bin:/app:ro" -v "$FP_SECRETS_DIR/client:/fixture:ro" -v "$FP_SECRETS_DIR/client:/run/fp:ro" \
 -v "$PWD/components/sdk-python/fuzzypeanut_sdk:/sdk/fuzzypeanut_sdk:ro" -v "$PWD/components/gateway/tests:/gateway-tests:ro" -v "$PWD/contracts:/contracts:ro" -v "$PWD/components/registry/tests:/tests:ro" \
 -v "$PWD/components/identity/tests/requirements.lock:/tmp/requirements.lock:ro" -v "${FP_TEST_WHEELS:-/tmp/fp-auth-wheels}:/wheels:ro" \
 python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7 sh -ec \
 'python -m pip install --no-cache-dir --no-index --find-links /wheels --require-hashes -r /tmp/requirements.lock --target /tmp/deps >/dev/null
  PYTHONPATH=/tmp/deps:/gateway-tests:/sdk python -Bu /tests/conformance.py'
