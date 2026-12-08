# PRD 0003 retained-data purge verification

The live AMD64 fixture ran retained uninstall, separate confirmation,
restricted owner maintenance and fresh reinstallation. The owner store is an
independent PostgreSQL application database. Its test rows were present before
application execution and uninstall. Registry, Gateway and the deployment
controller had no owner database maintenance credentials. The owner adapter
ran in a disposable Compose container and in a Restricted, tokenless K3s pod.
The fixture uses the same PostgreSQL and OpenSSL tooling as the documented
operator path.

The fixture tested unauthorized Registry and data-owner callers, unknown or
replacement owner keys, expired and altered confirmation, confirmation
replay, a forged receipt, an active hold, and denied deletion of a foreign
scope. It then forced loss of the first receipt after the database commit.
Two concurrent retries recovered identical receipts and the verified removal
count remained one. Registry blocked reapproval until the owner receipt was
verified. Other organizations, plugins and scopes remained readable through
the independent owner connection. Fresh fenced execution and a fresh data
scope followed completion.

Run from the repository root with the staged OCI fixture described in the
[integrated lifecycle evidence](../integrated-lifecycle/README.md).

```bash
docker build -f components/registry/Dockerfile -t fuzzypeanut-registry:prd0003-purge-bound .
export FP_TEST_LIVE_PURGE=1 FP_TEST_LIVE_UNINSTALL=1 FP_TEST_DATA_RETENTION=1
export FP_TEST_REGISTRY_IMAGE=fuzzypeanut-registry:prd0003-purge-bound
export FP_TEST_CONTROLLER_IMAGE=fuzzypeanut-deployment-controller:prd0003-ready-retry
export FP_LIVE_BLOBS=/path/to/staged/oci/blobs FP_LIVE_IMAGE_FILE=/path/to/image
FP_TEST_K3S=0 bash components/deployment-controller/tests/live_automatic_compose.sh
FP_TEST_K3S=1 bash components/deployment-controller/tests/live_automatic_compose.sh
```

See the [owner operating procedure](../../../../components/deploy/data-owner/README.md)
for scope binding, custody and retention assumptions. The test checks active
rows. It does not determine backup, archive, WAL or physical media erasure.

The existing TLS Registry and gateway regression suite passed with
`FP_TEST_UNINSTALL=1 FP_TEST_RELEASE_CHANGE=1 FP_TEST_RELEASE_TRANSITION=1`
and the same Registry tag. Reproduce the AMD64 image and Cargo inventory with
`FP_SCAN_COMPONENTS=registry FP_REGISTRY_SCAN_TAG=prd0003-purge-bound` and
`bash docs/evidence/prd-0003/connected-lifecycle/scan.sh docs/evidence/prd-0003/purge`.
The ARM64 result is a static cross-build.
