# Organization member removal and SDK capability decisions

The native membership form confirms removal of the selected canonical account from the selected organization. Authorization checks `platform.organizations.members.remove`, locks the current organization revision, and records the mutation and actor-attributed receipt together. Only another member without group assignments, permission scopes or entitlement rules is eligible. The operation leaves the account and its memberships in other organizations intact.

The TypeScript, Rust and Python SDK capability status models now generate from the same foundation schema. The shared contract cases verify that contradictory availability cannot enable an optional contribution. [TypeScript](sdk-ts.txt) · [Rust](sdk-rust.txt) · [Python](sdk-python.txt) · [OpenAPI](openapi.txt)

Run the focused browser scenario with the disposable runner.

```sh
docker build -t fuzzypeanut-authorization:prd0004-org-members components/authorization
docker build -t fuzzypeanut-gateway:prd0004-org-members components/gateway
docker build --build-arg FP_GATEWAY_IMAGE=fuzzypeanut-gateway:prd0004-org-members \
  -t fuzzypeanut-shell:prd0004-org-members-final -f components/shell/Dockerfile .
docker build -t fuzzypeanut-shell-browser:prd0004-org-members \
  -f components/shell/tests/Dockerfile components/shell
export FP_TEST_AUDIT_IMAGE=fuzzypeanut-audit:prd0004
export FP_TEST_IDENTITY_IMAGE=fuzzypeanut-identity:prd0004-profile
export FP_TEST_AUTHORIZATION_IMAGE=fuzzypeanut-authorization:prd0004-org-members
export FP_TEST_REGISTRY_IMAGE=fuzzypeanut-registry:prd0004-bindings-final
export FP_TEST_SHELL_IMAGE=fuzzypeanut-shell:prd0004-org-members-final
export FP_TEST_BROWSER_IMAGE=fuzzypeanut-shell-browser:prd0004-org-members
export FP_TEST_ADMIN_SHELL=1 FP_TEST_ORGANIZATION_MEMBERS=1
bash components/shell/tests/run-browser.sh
FP_TEST_ADMIN_K3S=1 bash components/shell/tests/run-browser.sh
```

Both targeted Chromium runs passed and each produced exactly one actor-attributed receipt. K3s exercised the live administrative Gateway with isolated fixture authorities. [Compose](compose.txt) · [Restricted K3s Gateway](k3s-gateway.txt)

The recorded advisory snapshot returned zero matches for the scanned amd64 artifacts and lockfiles. [Authorization scan](authorization-scan/scan.txt) · [Shell scan](shell-scan/scan.txt)
