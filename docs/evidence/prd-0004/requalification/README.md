# Optional capability and SDK verification

Run `bash contracts/conformance/run-sdk-https.sh` to exercise TypeScript, Rust and Python against the same isolated TLS server. The fixture checks the request body, TLS trust, credential handling, idempotency header, cursor escaping, error correlation and redirect refusal. [SDK results](sdk-https.txt)

Build the scratch Registry, Gateway, Shell and Chromium fixture before running the workspace suite.

```sh
docker build -t fuzzypeanut-registry:prd0004-bindings-final -f components/registry/Dockerfile .
docker build -t fuzzypeanut-gateway:prd0004-bindings-final components/gateway
docker build --build-arg FP_GATEWAY_IMAGE=fuzzypeanut-gateway:prd0004-bindings-final \
  -t fuzzypeanut-shell:prd0004-bindings-final -f components/shell/Dockerfile .
docker build -t fuzzypeanut-shell-browser:prd0004-bindings-final \
  -f components/shell/tests/Dockerfile components/shell

export FP_TEST_AUDIT_IMAGE=fuzzypeanut-audit:prd0004
export FP_TEST_AUTHORIZATION_IMAGE=fuzzypeanut-authorization:prd0004-group-remove
export FP_TEST_REGISTRY_IMAGE=fuzzypeanut-registry:prd0004-bindings-final
export FP_TEST_BROWSER_IMAGE=fuzzypeanut-shell-browser:prd0004-bindings-final
export FP_TEST_SHELL_IMAGE=fuzzypeanut-shell:prd0004-bindings-final

FP_TEST_OPTIONAL_BINDINGS=1 bash components/shell/tests/run-browser.sh
FP_TEST_ADMIN_SHELL=1 FP_TEST_GROUP_REMOVAL=1 bash components/shell/tests/run-browser.sh
FP_TEST_WORKSPACE_K3S=1 FP_TEST_OPTIONAL_BINDINGS=1 bash components/shell/tests/run-browser.sh
FP_TEST_ADMIN_K3S=1 FP_TEST_ADMIN_SHELL=1 FP_TEST_GROUP_REMOVAL=1 bash components/shell/tests/run-browser.sh
```

The workspace fixture uses real identity, authorization, Registry and Gateway enforcement with signed fixture artifacts. Its workload and activation-observation adapter are fixtures. The K3s variant deploys the Gateway and stages the signed module into its artifact claim. A complete Kubernetes controller-to-browser test must run application admission, deployment and activation on the live cluster.

The current accessibility runs exercise 320 px reflow at enlarged text size, forced colors and reduced motion alongside the existing Shell checks. Human screen-reader verification remains open. [Manual procedure](manual-screen-reader.md)

The scan logs identify the exact AMD64 images. The unfiltered SPDX and Grype JSON are retained alongside the logs. The December 3 advisory snapshot reported zero matches for these targets. Existing security obligations remain open. [Registry](registry-scan/scan.txt) · [Shell and lockfiles](shell-scan/scan.txt)

[Compose workspace](compose-workspace.txt) and [K3s Gateway workspace](k3s-workspace.txt) both completed the browser flow. Optional withdrawal removed the contribution within the test's five-second deadline without unmounting the consumer. Full module approval withdrawal removed the mount in 2.303 s on each target, measured from the fixture's operator request. [Compose administration](compose-admin.txt) and [K3s Gateway administration](k3s-admin.txt) passed the group write, replay, origin-isolation and authorization outage regressions. [OpenAPI validation](openapi.txt)
