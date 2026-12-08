# Organization profile and account details

The profile write uses the dedicated administration origin and requires `platform.organizations.profile.manage` for the selected organization. Authorization owns the existing organization record, checks the current revision under a row lock, and journals one result per exact request. The write changes the display name while preserving the organization identifier. The selector delivers labels only for memberships permitted by the current session's authentication policy. The account view retrieves the signed-in account's canonical display name through the existing session lookup.

Reproduce against the disposable browser fixture from the repository root. Use the audit and registry images referenced in the [membership evidence](../membership/README.md).

```sh
docker build -t fuzzypeanut-identity:prd0004-profile components/identity
docker build -t fuzzypeanut-authorization:prd0004-profile components/authorization
docker build -t fuzzypeanut-gateway:prd0004-profile-final components/gateway
docker build --build-arg FP_GATEWAY_IMAGE=fuzzypeanut-gateway:prd0004-profile-final \
  -t fuzzypeanut-shell:prd0004-profile-final -f components/shell/Dockerfile .
docker build -t fuzzypeanut-shell-browser:prd0004-profile-final \
  -f components/shell/tests/Dockerfile components/shell

export FP_TEST_AUDIT_IMAGE=fuzzypeanut-audit:prd0004
export FP_TEST_REGISTRY_IMAGE=fuzzypeanut-registry:prd0004-bindings-final
export FP_TEST_IDENTITY_IMAGE=fuzzypeanut-identity:prd0004-profile
export FP_TEST_AUTHORIZATION_IMAGE=fuzzypeanut-authorization:prd0004-profile
export FP_TEST_SHELL_IMAGE=fuzzypeanut-shell:prd0004-profile-final
export FP_TEST_BROWSER_IMAGE=fuzzypeanut-shell-browser:prd0004-profile-final
export FP_TEST_ADMIN_SHELL=1 FP_TEST_ORGANIZATION_PROFILE=1
bash components/shell/tests/run-browser.sh
FP_TEST_ADMIN_K3S=1 bash components/shell/tests/run-browser.sh
```

K3s hosts the live Helm Gateway. The fixture services remain outside the cluster. Full production-controller-to-browser verification remains open.

[Compose Chromium](compose.txt) · [Restricted K3s Gateway Chromium](k3s-gateway.txt) · [Compose membership regression](compose-membership-regression.txt) · [OpenAPI validation](openapi.txt)

The AMD64 scratch artifacts measured 3,510,911 bytes for Identity, 3,478,314 for Authorization and 2,971,157 for Shell. Compose observed 55.2 ms to Gateway HTTPS readiness and 5,588 KiB RSS with zero CPU seconds measured during the one-second idle sample. Offline scans reported zero matches against the recorded December 3 advisory snapshot. Production qualification remains blocked. [Identity scan](identity-scan/scan.txt) · [Authorization scan](authorization-scan/scan.txt) · [Shell scan](shell-scan/scan.txt)
