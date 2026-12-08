# Controller-to-browser lifecycle

The live lifecycle runner signs the synthetic calendar's frontend and stages it with its digest-pinned workload. The production-intended controller creates the workload. The existing mTLS readiness and activation path publishes the route. Chromium loads the signed module from the Shell and verifies that an authenticated application request reaches that workload. The test issues its session through the real Identity service using a signed fixture provider assertion. Native browser sign-in has separate evidence in this PRD.

Use the ingress-qualified OCI artifact with the application GET endpoint (rather than the readiness-only fixture) and the artifact construction documented in the [PRD 0003 connected lifecycle evidence](../../prd-0003/connected-lifecycle/README.md). Select the following settings and run the same entry point for each runtime.

```sh
export FP_TEST_CONNECTED=1 FP_TEST_LIVE_READINESS=1 FP_TEST_LIVE_INGRESS=1 FP_TEST_LIVE_BROWSER=1
export FP_TEST_REGISTRY_IMAGE=fuzzypeanut-registry:prd0004-bindings-final
export FP_TEST_CONTROLLER_IMAGE=fuzzypeanut-deployment-controller:prd0003-ready-retry
export FP_TEST_AUTHORIZATION_IMAGE=fuzzypeanut-authorization:prd0004-profile
export FP_TEST_IDENTITY_IMAGE=fuzzypeanut-identity:prd0004-profile
export FP_TEST_SHELL_IMAGE=fuzzypeanut-shell:prd0004-profile-final
export FP_TEST_BROWSER_IMAGE=fuzzypeanut-shell-browser:prd0004-profile-final
export FP_LIVE_IMAGE_TAG=fuzzypeanut/prd0003-app-readiness:ingress
export FP_LIVE_BLOBS="$fixture/blobs/sha256" FP_LIVE_IMAGE_FILE="$fixture/image"
FP_TEST_K3S=0 bash components/deployment-controller/tests/live_automatic_compose.sh
FP_TEST_K3S=1 bash components/deployment-controller/tests/live_automatic_compose.sh
```

The operator fixture submits and withdraws approval using the existing service-owned commands. Native browser lifecycle administration is a separate deliverable.

The readiness-only fixture returned HTTP 501 after activation because it implemented only POST challenge handling. The ingress-qualified image implements the application GET endpoint. This is a test artifact selection difference. The browser run uses the ingress-qualified immutable digest `sha256:467850336ca4718ab1196c5507eaa934c20a497b0384d7b3bce8067356acd0f6`. [Compose run](compose.txt) · [K3s run](k3s.txt)
