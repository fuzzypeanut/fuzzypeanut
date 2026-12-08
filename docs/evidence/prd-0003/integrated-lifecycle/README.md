# Integrated deployment ingress and retained uninstall

Build the synthetic application as described in the earlier [readiness
fixture](../connected-lifecycle/README.md#deployed-application-readiness).
Use the resulting exact image and staged OCI blobs, and set
`FP_TEST_LIVE_INGRESS=1` in addition to the readiness flags. The fixture runs
the Rust Registry, deployment controller, Identity, Authorization and Gateway,
then opens an authenticated event stream from the controller-deployed app.
The app requires mTLS and rejects a browser cookie at the workload boundary.
The test withdraws its entitlement in PostgreSQL, measures through stream
termination and checks a new request is denied. The AMD64 results are
single-gateway results for each deployment target. The earlier two-replica
fixture exercised the wider set of revocation causes separately.

The K3s fixture runs the gateway in a Restricted pod. Its test client uses a
temporary port-forward bound to the disposable node's private Docker network
address. The gateway forwards to the deployed application through its private
ClusterIP Service. The test publishes no host port. Compose uses an internal
bridge to the app. An early Compose run completed the assertions but left an
empty test network because it attempted removal before stopping the gateway.
The network was removed and teardown now removes the gateway first.

To test the Registry's retained uninstall, build the updated scratch image
with `docker build -f components/registry/Dockerfile -t fuzzypeanut-registry:prd0003-uninstall .`.
Run the existing TLS suite with `FP_TEST_UNINSTALL=1 FP_TEST_RELEASE_CHANGE=1
FP_TEST_RELEASE_TRANSITION=1 FP_TEST_REGISTRY_IMAGE=fuzzypeanut-registry:prd0003-uninstall`.
The catalog test uses synthetic runtime observations. For the live Compose
retention fixture use that Registry tag with `FP_TEST_LIVE_UNINSTALL=1`
and `FP_TEST_DATA_RETENTION=1`. This fixture uses the exact OCI workload from
the earlier isolated lifecycle test.

For the live release fixture, build a second image from the same test
Dockerfile with `--label fuzzypeanut.fixture.release=upgrade` and a separate
local tag. Export both OCI blobs as in the readiness procedure. Set
`FP_TEST_LIVE_RELEASE_CHANGE=1`, `FP_LIVE_UPGRADE_BLOBS` and
`FP_LIVE_UPGRADE_IMAGE_FILE`. On K3s also set the local
`FP_LIVE_UPGRADE_IMAGE_TAG`. The signed upgrade binds the distinct OCI
digest; the rollback reuses the exact prior signed candidate. Neither
operation uses stateful migrations.
