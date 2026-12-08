# Connected execution, gateway forwarding and release transition evidence

Run the AMD64 gateway fixture from the repository root after building the
scratch images. `components/gateway/tests/run-tls.sh` identifies the service
image tags and pins the fixture image, PostgreSQL image and Python packages.
Inventory and audit the exact component digests with the colocated `scan.sh`.
The fixture runs real Registry, Identity and Authorization binaries against
separate databases and forwards mTLS traffic to a synthetic SSE application.
It exercises certificate checking and an authoritative workload-key
challenge on each authorization renewal. It does not exercise browser
navigation or a full deployment-to-gateway rollout.

```bash
docker build -t fuzzypeanut-gateway:prd0003-secured components/gateway
export FP_TEST_GATEWAY_IMAGE=fuzzypeanut-gateway:prd0003-secured
docker build -t fuzzypeanut-deployment-controller:prd0003-connected components/deployment-controller
docker build -t fuzzypeanut-registry:prd0003-lifecycle-tested -f components/registry/Dockerfile .
FP_TEST_REGISTRY_IMAGE=fuzzypeanut-registry:prd0003-lifecycle-tested \
  FP_TEST_RELEASE_CHANGE=1 FP_TEST_RELEASE_TRANSITION=1 FP_GATEWAY_REPLICAS=2 \
  bash components/gateway/tests/run-tls.sh
FP_GATEWAY_REPLICAS=2 FP_GATEWAY_WITHDRAW=publisher bash components/gateway/tests/run-tls.sh
FP_GATEWAY_REPLICAS=2 FP_GATEWAY_WITHDRAW=approval bash components/gateway/tests/run-tls.sh
```

The connected operator fixture uses the same signed, digest-bound OpenTelemetry
OCI artifact as the prior isolated executor runs. The adapter test uses
synthetic credential values for file and Secret projection. The workload does
not implement the readiness proof protocol. Registry does not publish it.

```bash
FP_TEST_CONNECTED=1 FP_TEST_K3S=1 FP_TEST_INTERRUPT=1 FP_TEST_DATA_RETENTION=1 FP_TEST_TERMINAL=1 \
  FP_TEST_REGISTRY_IMAGE=fuzzypeanut-registry:prd0003-connected \
  FP_TEST_CONTROLLER_IMAGE=fuzzypeanut-deployment-controller:prd0003-connected \
  FP_LIVE_BLOBS=/path/to/verified/oci/blobs FP_LIVE_IMAGE_FILE=/path/to/image-reference \
  bash components/deployment-controller/tests/live_automatic_compose.sh
```

The initial stream logs measure from the withdrawal command acknowledgement
and from operator invocation. The updated fixture enables PostgreSQL commit
timestamp tracking for its disposable server, reads the commit time of the
changed authority record, and compares it to the latest denial across the
tested connections. Both timestamps use the same host clock.
The test client consumed events as they became available. Transport-buffered
and previously delivered bytes cannot be recalled. The outage cases use real
database locks and test fail-closed unavailability. The initial logs cover
a single active stream and a single gateway instance. The two-replica fixture
opens concurrent streams against separate gateway processes on the same
Docker fixture network. The release test uses
signed candidates with synthetic running and cleanup observations to
exercise the Registry transaction. It does not establish a live upgrade.

## Deployed application readiness

The optional test app image is built locally from the pinned Python fixture
and uses the mounted Ed25519 key to answer a fresh mTLS challenge. It is test
code only. Its OCI digest, application TLS certificate and Identity key
admission are separate inputs. To reproduce the AMD64 application fixture:

```bash
docker build -t fuzzypeanut-deployment-controller:prd0003-ready-retry components/deployment-controller
docker build -t fuzzypeanut/prd0003-app-readiness:fixture \
  -f components/deployment-controller/tests/Readiness.Dockerfile \
  components/deployment-controller/tests
fixture=$(mktemp -d)
docker image inspect fuzzypeanut/prd0003-app-readiness:fixture \
  --format 'docker.io/{{index .RepoDigests 0}}' >"$fixture/image"
docker save fuzzypeanut/prd0003-app-readiness:fixture | tar -x -C "$fixture" blobs/sha256
FP_TEST_CONNECTED=1 FP_TEST_LIVE_READINESS=1 FP_TEST_DATA_RETENTION=1 \
  FP_TEST_REGISTRY_IMAGE=fuzzypeanut-registry:prd0003-lifecycle-tested \
  FP_TEST_CONTROLLER_IMAGE=fuzzypeanut-deployment-controller:prd0003-ready-retry \
  FP_LIVE_BLOBS="$fixture/blobs/sha256" FP_LIVE_IMAGE_FILE="$fixture/image" \
  bash components/deployment-controller/tests/live_automatic_compose.sh
```

For the disposable K3s path, also set `FP_TEST_K3S=1` and
`FP_LIVE_IMAGE_TAG=fuzzypeanut/prd0003-app-readiness:fixture`. That
run imports the same exact OCI artifact into K3s and activates the
Kubernetes deployment instead of the Compose deployment.

The first K3s activation attempts returned `READINESS_UNAVAILABLE` and left
no published route. A probe from the authorized namespace reached both
platform authorities and recorded TCP connection refusal at the application
Service during startup. The revised activator qualifies the Service name
and retries endpoint connection failures with fresh handoff and readiness
checks. The rerun exercised the same application image and permission
boundary on both targets. Registry route lookup remained unavailable until
activation and rejected the route after approval withdrawal.
