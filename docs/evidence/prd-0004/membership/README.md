# Group membership and SDK capability decisions

The three SDKs use the same optional-capability decision fixture. It checks availability, absent entries, degraded service, unsupported features and denied access. The helpers consume effective decisions supplied by a platform authority. SDK transport and fixture-based browser lifecycle evidence from the preceding checkpoint remain in [requalification](../requalification/README.md).

[TypeScript](sdk-typescript.txt) · [Rust](sdk-rust.txt) · [Python](sdk-python.txt)

The membership write is owned by Authorization. It requires `platform.groups.members.manage` for the current organization, a matching policy revision and a request identifier. Authorization locks that organization's snapshot, verifies the account is already an organization member, and permits changes only when the target group has zero allow and deny rules. The mutation and actor-attributed receipt commit together. The memberships form uses the same dedicated administrative origin as the group catalog. The current group catalog also requires `platform.groups.create` to display that form. This slice leaves organization membership and permission-bearing group changes to their separate administrative workflows.

Reproduce the focused browser run with these image selections and the existing test certificates and wheel fixtures.

```sh
docker build -t fuzzypeanut-authorization:prd0004-membership components/authorization
docker build -t fuzzypeanut-gateway:prd0004-membership components/gateway
docker build --build-arg FP_GATEWAY_IMAGE=fuzzypeanut-gateway:prd0004-membership \
  -t fuzzypeanut-shell:prd0004-membership-final -f components/shell/Dockerfile .
docker build -t fuzzypeanut-shell-browser:prd0004-membership-final \
  -f components/shell/tests/Dockerfile components/shell

export FP_TEST_AUTHORIZATION_IMAGE=fuzzypeanut-authorization:prd0004-membership
export FP_TEST_SHELL_IMAGE=fuzzypeanut-shell:prd0004-membership-final
export FP_TEST_BROWSER_IMAGE=fuzzypeanut-shell-browser:prd0004-membership-final
export FP_TEST_AUDIT_IMAGE=fuzzypeanut-audit:prd0004
export FP_TEST_REGISTRY_IMAGE=fuzzypeanut-registry:prd0004-bindings-final
export FP_TEST_ADMIN_SHELL=1 FP_TEST_GROUP_MEMBERSHIP=1
bash components/shell/tests/run-browser.sh
FP_TEST_ADMIN_K3S=1 bash components/shell/tests/run-browser.sh
```

The Kubernetes browser scenario exercises the Helm Gateway against real fixture authorities. A fully integrated controller-to-browser lifecycle remains a separate acceptance obligation. [Manual screen-reader procedure](../requalification/manual-screen-reader.md)

Both focused browser runs passed. Each recorded exactly two committed operations, one add and one remove, with the canonical actor in the journal. [Compose](compose.txt) · [K3s](k3s.txt) · [OpenAPI validation](openapi.txt)

The pinned offline scans reported zero matches against the December 3 advisory snapshot. The AMD64 scratch Shell image measured 2,967,617 bytes. The AMD64 Authorization image measured 3,469,336 bytes. Compose measured 54.8 ms to local Gateway HTTPS readiness and 5,584 KiB RSS with zero measured CPU seconds during a one-second idle sample. The K3s test log records the local supporting Gateway process separately from the Helm Gateway used by Chromium. [Authorization scan](authorization-scan/scan.txt) · [Shell scan](shell-scan/scan.txt)
