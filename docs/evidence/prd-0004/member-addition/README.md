# Organization member addition

Identity checks the existing canonical account and signs its eligibility together with the target account ID, request ID, and expected policy revision. Authorization checks the current organization grant and verifies the target binding before adding a membership with no assigned groups or permission scopes. The operation and actor-attributed receipt commit in one transaction.

Use the existing [organization member fixture](../organization-members/README.md). Build the final Identity, Authorization, Gateway and Shell from this branch under the tags below and rebuild the browser fixture.

```sh
docker build -t fuzzypeanut-identity:prd0004-org-add components/identity
docker build -t fuzzypeanut-authorization:prd0004-org-add components/authorization
docker build -t fuzzypeanut-gateway:prd0004-org-add components/gateway
docker build --build-arg FP_GATEWAY_IMAGE=fuzzypeanut-gateway:prd0004-org-add \
  -t fuzzypeanut-shell:prd0004-org-add -f components/shell/Dockerfile .
docker build -t fuzzypeanut-shell-browser:prd0004-org-add \
  -f components/shell/tests/Dockerfile components/shell
export FP_TEST_AUDIT_IMAGE=fuzzypeanut-audit:prd0004
export FP_TEST_IDENTITY_IMAGE=fuzzypeanut-identity:prd0004-org-add
export FP_TEST_AUTHORIZATION_IMAGE=fuzzypeanut-authorization:prd0004-org-add
export FP_TEST_REGISTRY_IMAGE=fuzzypeanut-registry:prd0004-bindings-final
export FP_TEST_SHELL_IMAGE=fuzzypeanut-shell:prd0004-org-add
export FP_TEST_BROWSER_IMAGE=fuzzypeanut-shell-browser:prd0004-org-add
export FP_TEST_ADMIN_SHELL=1 FP_TEST_ORGANIZATION_ADD=1
bash components/shell/tests/run-browser.sh
FP_TEST_ADMIN_K3S=1 bash components/shell/tests/run-browser.sh
```

[OpenAPI validation](openapi.txt)

[Compose Chromium](compose.txt) · [Restricted K3s Gateway](k3s-gateway.txt) · [TypeScript request conformance](sdk-typescript.txt)

The offline scans identify the exact AMD64 scratch images and lockfiles. The recorded advisory snapshot returned zero matches. [Identity](identity-scan/scan.txt) · [Authorization](authorization-scan/scan.txt) · [Shell](shell-scan/scan.txt)
