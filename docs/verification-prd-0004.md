# PRD 0004 verification

PRD 0004 is in progress. Its [acceptance matrix](../prds/Done/0004-shell-design-sdks.md#current-acceptance-matrix) records the remaining work.

## AMD64 browser fixture

The disposable Compose test runs PostgreSQL and separate service processes for native authentication, identity, authorization, Registry and Gateway. Each authority uses its own database and runtime role. The signed synthetic application uses a disposable TLS server and a test-only Registry runtime observation. This exercises the live authoritative browser path and signed module lifecycle. Integrated controller-to-browser verification remains a separate acceptance obligation.

Build the Registry with its checked-in Dockerfile and build the Shell with the Gateway image from the same commit. Build the browser fixture with `docker build -t fuzzypeanut-shell-browser:prd0004-current -f components/shell/tests/Dockerfile components/shell`. With the foundation fixture images and hashed Python wheels available, run:

```bash
FP_TEST_AUTHORIZATION_IMAGE=fuzzypeanut-authorization:prd0004 \
FP_TEST_AUDIT_IMAGE=fuzzypeanut-audit:prd0004 \
FP_TEST_BROWSER_IMAGE=fuzzypeanut-shell-browser:prd0004-current \
FP_TEST_SHELL_IMAGE=fuzzypeanut-shell:prd0004-current \
FP_TEST_REGISTRY_IMAGE=fuzzypeanut-registry:prd0004-qualified \
bash components/shell/tests/run-browser.sh
```

Chromium uses a disposable private CA exception for the browser-facing test origin. Each Gateway peer verifies its pinned CA. No fixture service publishes a host port. The runner removes only its own containers and volume. The application module is authorized, loaded and withdrawn without rebuilding the browser bundle. The browser verifies local password and TOTP, recovery code replay denial, same-origin enforcement, session logout and revoked-cookie rejection, organization filtering, signed module mount and teardown, failed mount containment, passkey registration and sign-in, keyboard modal dismissal and focus return, persisted theme and reflow at 320 px and 1440 px. A real Dex OIDC authorization-code exchange established the same platform actor as local authentication. The external session excluded the local-only organization and could be logged out at the platform. The authenticated module made an HTTP/2 application API call through the Gateway and received the real fixture response. The audit view displayed ledger data written via an independently authorized Audit API client and denied access to the other organization’s ledger. [Build and test log](evidence/prd-0004/compose-browser-current.txt)

The foreground browser removed the mounted application 1.301 s after the fixture requested approval withdrawal. This measures operator request to visible teardown, including fixture scheduling. A second run observed 1.294 s and rejected requests for an altered digest and for the valid digest under a different tenant. [Artifact and tenant negative tests](evidence/prd-0004/compose-browser-artifacts.txt)

Earlier PRD 0003 measurements cover commit-to-denial on active server streams. Background-browser scheduling and information already delivered are outside the foreground observation.

## SDK and artifacts

### Generated event envelopes

Rust, Python and TypeScript generate the event envelope from `foundation/v1.schema.json`. The shared fixtures cover optional actor, resource and causation fields, and preserve explicit null values inside the payload. The pinned Python container ran `python -B contracts/conformance/generate_authorization.py --check`, `python -B contracts/conformance/validate.py` with the hash-locked requirements, and `python -B -m unittest discover -s components/sdk-python/tests -p test_wire.py`. The pinned Node container ran `node --test components/sdk-typescript/tests/wire.mjs` and `npm run build` for the TypeScript package. The pinned Rust container ran `cargo test --locked --manifest-path components/sdk-rust/Cargo.toml --test wire`. All checks exited 0. These checks cover the shared event model and wire representation.

The three packages are independently versioned at 0.1.0. The TypeScript browser client uses same-origin session cookies. The Rust and Python server clients take scoped caller proofs and pinned TLS roots. The shared fixture checks resource JSON, organization scope and transport rejection cases across the initial client surface. Generated clients and the full compatibility matrix remain open. [Python](evidence/prd-0004/python-sdk.txt) · [Rust](evidence/prd-0004/rust-sdk.txt) · [TypeScript](evidence/prd-0004/typescript-sdk.txt)

The Shell image is the existing static musl Gateway in scratch with compiled frontend assets. The current AMD64 image measured 2,909,573 bytes under UID/GID 999. In the fixture, Gateway reached its HTTPS page in 53.2 ms, used 5,576 KiB process RSS and consumed no CPU ticks over one idle second. Gateway has no database connection. These measurements cover the isolated process and exclude the complete foundation deployment. The frontend build reports uncompressed and gzip bundle sizes in the browser log. Syft 1.42.3 and Grype 0.112.0 returned zero matches for the runtime image, Gateway Cargo lockfile, Rust SDK Cargo lockfile and npm lockfile against the recorded 2026-12-03 advisory snapshot. These results cover scanner visibility for those inputs. Registry, Identity and Authorization also had zero matches for their updated runtime artifacts and locked Rust dependencies. Existing platform findings and security acceptance still block production. [Registry](evidence/prd-0004/registry/scan.txt) · [Identity](evidence/prd-0004/identity/scan.txt) · [Authorization](evidence/prd-0004/authorization/scan.txt) [Reproduction](evidence/prd-0004/scan.sh) · [Results](evidence/prd-0004/scan-current.txt) · [Unfiltered evidence](evidence/prd-0004/current) · [OpenAPI validation](evidence/prd-0004/openapi.txt)

| SDK version | Qualified contract at this checkpoint | Evidence |
|---|---|---|
| TypeScript 0.1.0 | Same-origin Shell v1 transport, typed errors, organization-scoped application discovery and an optional contribution availability helper | Three deterministic Node tests and browser flows |
| Rust 0.1.0 | Foundation v1 resource reference serialization and pinned HTTPS client build | One resource wire fixture |
| Python 0.1.0 | Foundation v1 resource reference and authorization request shape, rejection of invalid transport paths before proof use | Two isolated unittest cases |

These are pre-release clients. The public schema and contract own wire compatibility. Local SDK packaging passed for the TypeScript JavaScript/declaration tarball, the independently importable Python wheel and the Cargo crate verification build. Generated-client comparison, broader behavioral conformance and published migration notes remain required before the PRD integration gate. [TypeScript package](evidence/prd-0004/typescript-package.txt) · [Python wheel](evidence/prd-0004/python-package.txt) · [Rust crate](evidence/prd-0004/rust-package.txt)

### Workload authorization compatibility and migration

| SDK | Workload authorization v1 | Shared Foundation v1 models |
|---|---|---|
| TypeScript 0.1.0 | `checkAuthorization(transport, check)` uses an injected workload transport. Browser Shell requests use same-origin cookies. | Resource references, capability status and event envelopes |
| Python 0.1.0 | `Client.check_authorization(check)` uses the client's scoped proof callback and configured TLS CA. | Resource references, capability status and event envelopes |
| Rust 0.1.0 | `Client::check_authorization(&check, proof)` uses the supplied scoped proof and the client's configured TLS CA. | Resource references, capability status and event envelopes |

Migrate hand-written workload authorization requests to the generated check and decision models. Use the result only for the resource and action evaluated by that request. Rust and Python retain their boolean `authorization` helpers for call sites that only need allow or deny. Treat an API or transport error as a failed check. For optional contributions, use the generated capability status and existing availability helper with the current authority response. Capability status controls display. Access still requires the capability's own authorization check.

Run `bash contracts/conformance/run-sdk-https.sh` from the repository root. It checks generated files against the workload Authorization v1 and shared Foundation v1 contracts, then exercises all three clients against the same disposable HTTPS fixture. The fixture uses synthetic proofs and decisions. Coverage applies to the generated workload authorization operation and the tested wire models. Broader generated API coverage and stable public support qualification remain open.

The same Shell assets were packaged with an AArch64 scratch Gateway. The local ARM64 image measured 2,751,948 bytes. ELF inspection verified AArch64, with no interpreter or dynamic library dependency. QEMU reached and correctly rejected startup without configuration. The AArch64 Gateway passed the browser fixture under QEMU with AMD64 foundation services, including 1.301 s visible approval withdrawal and HTTPS startup in 147.0 ms. Its 26,076 KiB RSS includes emulation. Native ARM64 deployment qualification remains open. [Emulated browser log](evidence/prd-0004/compose-browser-arm64.txt) · [Cross-build procedure](evidence/prd-0004/arm64.sh) · [Build evidence](evidence/prd-0004/arm64-build.txt)

## Deployment packaging

Run `bash components/shell/tests/run-k3s-packaging.sh` with the exact qualified Shell image. The script installs the chart on a disposable K3s node with Restricted Pod Security, a dedicated TLS configuration Secret, an artifact claim, and an ingress allow-list. An approved probe received the HTTPS page, its JavaScript asset and the anonymous-session rejection. An unlabeled probe was denied while the approved path remained available. The service was ClusterIP. Compose config validation and Helm strict lint also passed. Full Kubernetes browser authentication and controller-to-module lifecycle verification remain open. [Live workload evidence](evidence/prd-0004/k3s-packaging.txt) · [Lint and configuration](evidence/prd-0004/deployment-lint.txt)

## Administrative group creation

The administrative Gateway requires a hostname distinct from the application hostname and uses a host-only platform session. It refuses module assets and application forwarding. The normal Gateway refuses administrative routes. Authorization verifies a tenant-bound delegation and applies its current policy. Group creation uses the checked policy revision and inserts an empty group, actor-attributed journal entry, and idempotency receipt in one database transaction. It gives no member a role or grant.

The browser verified native entry and creation, audit reads, stale revisions, mismatched retry intent, one winner for concurrent writes, injection of unsupported grant fields, cross-organization denial, foreign-origin requests, and session rejection after logout. The fixture inspected the real PostgreSQL policy and matched three mutation receipts to the attributed journal entries. One Compose run measured 111 ms from withdrawal request to denial and 67 ms from database transaction start to denial. The corresponding K3s run measured 114 ms and 80 ms respectively. Transaction start precedes commit and gives a conservative upper bound. These measurements concern the tested group grant. [Compose browser](evidence/prd-0004/admin/compose-admin.txt) · [K3s browser](evidence/prd-0004/admin/k3s-admin.txt)

The K3s browser reached a live restricted Helm Gateway through a loopback port-forward. The Gateway called real independently owned Rust authorities and PostgreSQL on the disposable fixture network. That run verifies administrative HTTP mutations through a Kubernetes Gateway. Fully Kubernetes-hosted authorities and integrated plugin controller/browser lifecycle remain unqualified.

Run the [browser fixture](../components/shell/tests/run-browser.sh) with `FP_TEST_ADMIN_SHELL=1`. Add `FP_TEST_ADMIN_K3S=1` for the Helm deployment. Set `FP_TEST_SCREENSHOTS_DIR` to preserve browser captures. Captures were made using fixture data after the successful mutation. [Workspace](evidence/prd-0004/admin/shell-workspace.png) · [Compose administration](evidence/prd-0004/admin/compose-admin.png) · [K3s administration](evidence/prd-0004/admin/k3s-admin.png)

TypeScript, Python and Rust share the path cases in `contracts/shell/sdk-fixtures.json`. The boundary rejects path traversal, encoded separators, empty segments, fragments, backslashes, whitespace and control characters before credentials are used. [TypeScript](evidence/prd-0004/admin/typescript-sdk.txt) · [Python](evidence/prd-0004/admin/python-sdk.txt) · [Rust](evidence/prd-0004/admin/rust-sdk.txt)

Offline Syft and Grype scans of the updated Shell/Gateway and Authorization artifacts and their lockfiles reported zero matches using the recorded December 3 advisory snapshot. The reports apply to the image IDs shown in their scan logs. Production release and its outstanding infrastructure security findings remain blocked. [Shell scan](evidence/prd-0004/admin/shell-scan/scan.txt) · [Authorization scan](evidence/prd-0004/admin/authorization-scan/scan.txt)

The exact scanned group-administration image also passed the distinct ordinary-account and authority-outage tests on both targets. An outage returned 503 and the fixture found no extra mutation receipt after recovery. The final Compose run took 537 ms from withdrawal request to denial and at most 100 ms from commit to denial. The K3s run took 545 ms and at most 40 ms respectively. These are sampled conditions. [Final Compose run](evidence/prd-0004/admin/compose-security.txt) · [Final K3s run](evidence/prd-0004/admin/k3s-security.txt)

## Visual product review

Design system 0.2.0 provides the shared Shell frame, navigation, page headers, forms, tables and status treatments. The workspace and administrative origins use the same components while retaining their existing authorization boundary. The catalog lives under Account → Developer tools. Organization and group labels are formatted for display and the underlying API keys remain unchanged.

The container build reported zero Svelte errors and warnings. Chromium passed the Compose workspace, Compose administration, and K3s administrative Gateway flows. Checks covered selected navigation state, keyboard tab selection, modal focus return, invalid group-name feedback, theme selection, 320 px reflow, and six sampled text contrast pairs at or above 4.5:1 in each theme. Manual screen-reader qualification remains open. The previous authorization cases still passed. Module teardown took 1.324 s from the fixture withdrawal request. Administrative withdrawal commit-to-denial upper bounds were 120 ms on Compose and 21 ms through the K3s Gateway in the tested conditions.

The revised 2,927,048-byte AMD64 Shell image and recorded lockfile scans returned zero matches against the December 3 advisory snapshot. Existing production qualification obligations remain. [Screenshots, commands and evidence](evidence/prd-0004/visual/README.md)

## First-class application workspaces and empty-group removal

The application Shell now publishes authorized applications as links and gives a mounted module the available workspace. Its application-specific address survives reloads and browser Back and Forward. The signed conformance module navigated to an internal agenda from its own toolbar. Chromium rechecked tenant scope, replayed a revoked address, and verified that normal navigation tears down old mounts. Dex login returned to the requested address and rechecked authorization before mounting. Browser storage preserved navigation collapse and density preferences. Visible module teardown took 1.801 s from the fixture withdrawal request in the measured Compose run.

A distinct administration permission now allows confirmed removal of an empty group. Authorization checks the policy revision, group membership and permission rules in the owning transaction. Compose and K3s exercised cancellation, successful removal, exact replay, altered-intent rejection, protected group rejection and ordinary-account denial. A single actor-attributed removal receipt persisted in each run. The database transaction-start-to-denial upper bounds in the administrative withdrawal checks were 35 ms on Compose and 11 ms through the K3s Gateway.

The Svelte build, canonical route fixtures and OpenAPI validation passed. The updated AMD64 Shell image measured 2,932,401 bytes. The Compose fixture observed HTTPS readiness in 53.8 ms and 5,560 KiB Gateway RSS over the one-second idle sample. Offline scans reported zero matches for the updated images and recorded lockfiles against the same December 3 snapshot. The production release gate remains blocked. [Screenshots, exact runs and scan evidence](evidence/prd-0004/workspace/README.md)

## Optional capabilities and SDK transport

The Registry derives optionality from the signed consumer manifest and checks the pinned provider candidate. The Gateway confirms the user's current route authorization and the provider's live readiness. The Shell publishes changes only to the matching active mount. Compose Chromium verified withdrawal of a signed provider's optional contribution within five seconds while the consuming application stayed mounted. Application approval withdrawal removed the module in 2.303 s from the fixture's operator request. Group write regressions passed on Compose, including unauthorized, cross-tenant, replay, stale revision, revoked grant and fail-closed authority-outage cases. [Workspace](evidence/prd-0004/requalification/compose-workspace.txt) · [Administration](evidence/prd-0004/requalification/compose-admin.txt)

TypeScript, Rust and Python passed the shared HTTPS transport suite. It exercises real request serialization, cursor and idempotency handling, typed error correlation and redirect denial. The updated OpenAPI document validated. Chromium also passed 200% text sizing at 320 px, forced colors and reduced motion at 768 px. Human screen-reader checks remain outstanding. [Evidence and commands](evidence/prd-0004/requalification/README.md) · [Manual test procedure](evidence/prd-0004/requalification/manual-screen-reader.md)

The AMD64 scratch Shell image was 2,960,071 bytes and the Registry 6,295,314 bytes. The Compose workspace observed 54.3 ms to Gateway HTTPS readiness and 5,676 KiB RSS with 0.000 CPU seconds over a one-second idle sample. Syft and Grype inventories are preserved with the image IDs and advisory snapshot. The scanners reported zero matches for the recorded targets. Production release remains blocked. [Registry scan](evidence/prd-0004/requalification/registry-scan/scan.txt) · [Shell scan](evidence/prd-0004/requalification/shell-scan/scan.txt)

The Restricted K3s Gateway also passed the Chromium workspace and administrative suites. The workspace loaded the signed module from the Kubernetes artifact claim, forwarded authenticated requests, and completed native authentication, recovery, passkey, Dex and logout flows against the fixture authorities. It removed the optional contribution while preserving the consumer mount and withdrew full module access in 2.303 s from the operator request. The group-administration database transaction-start-to-denial upper bounds were 23 ms on Compose and 24 ms through the K3s Gateway. A fully integrated Kubernetes controller-to-browser lifecycle, remaining native administrative writes and generated-client SDK conformance still require implementation and verification. [K3s workspace](evidence/prd-0004/requalification/k3s-workspace.txt) · [K3s administration](evidence/prd-0004/requalification/k3s-admin.txt)

## Native group membership

Authorization now owns a revision-guarded write for adding and removing an existing organization member in a group without permission rules. The administration Shell uses the existing dedicated origin and typed SDK transport. The operation requires a distinct scoped grant and commits its membership change and actor-attributed receipt in one transaction. The targeted Chromium suite exercises native add and remove, exact retry, changed intent, forged origin, cross-organization denial, ordinary member denial, unknown account rejection and denial for both grant-bearing and deny-bearing groups. The fixture independently queries the owning database for the two receipts, the matching journal attribution and the final membership state. [Commands and evidence](evidence/prd-0004/membership/README.md)

The three SDKs also passed a common provider-independent optional capability fixture with available, absent, unauthorized, degraded, unsupported and unavailable cases. This verifies effective capability decisions in the SDKs. Generated clients and broader capability interoperability remain open. The updated Shell OpenAPI document validated. [SDK and contract results](evidence/prd-0004/membership/README.md)

## Organization profile and canonical account details

The native administration Shell updates the selected organization's display name through the Authorization service. It preserves the organization identifier and uses the shared revision, actor-bound replay receipt and origin checks. The organization selector updates after rechecking membership. The account view reads the current user's canonical display name from Identity. Chromium verified the profile update, selector refresh, account display, replay, stale revision denial, ordinary member denial, cross-organization denial and foreign-origin rejection. The fixture queried the owning database for one committed receipt and its matching actor journal entry. [Commands and evidence](evidence/prd-0004/organization-profile/README.md)

## Controller-to-browser verification

The production-intended controller deployed and activated the digest-pinned signed fixture on Compose and K3s. Chromium discovered the application, mounted its signed module and fetched the running backend through authenticated ingress. An independent active-stream probe measured commit-to-termination intervals of 982.8 ms on Compose and 1980.9 ms on K3s. Chromium removed the module and denied a stale deep link after policy withdrawal. The fixture used operator commands for deployment intent and revocation and received its test session from Identity. Native lifecycle administration and account/provider administration remain separate acceptance requirements. [Live commands and logs](evidence/prd-0004/controller-browser/README.md)

## Organization membership removal and generated capability status

Chromium verified confirmed removal of an existing eligible membership, cancellation, replay, changed intent, cross-tenant denial, ordinary-member denial and administrator protection. The removed account's active session stopped listing the organization. The authority recorded one matching receipt and actor journal entry. The fixture used the normal browser ingress and the Authorization service's owning database. The SDKs generated capability types from the shared schema and passed a contradictory availability case in all three languages. [Evidence and commands](evidence/prd-0004/organization-members/README.md)

## Organization membership addition

Chromium added an enabled canonical account to an organization and observed the new membership from that member's existing session. The tests rejected unknown and disabled accounts, cross-tenant and ordinary-member requests, a foreign origin, and changed replay payloads. A direct request to the owning service proved that missing and altered target bindings were rejected even with a validly signed delegation. The database recorded one actor-attributed receipt and a membership with no groups or permission scopes. [Evidence and commands](evidence/prd-0004/member-addition/README.md)

## Account suspension and restoration

Built the AMD64 scratch image with `docker build -t fuzzypeanut-identity:prd0004-account-lifecycle components/identity`. Generated fresh TLS fixtures with `components/deploy/tests/make-fixtures.sh` and started an isolated PostgreSQL with `docker compose -p fuzzypeanut-prd0004-account -f components/deploy/compose.yaml -f components/deploy/tests/compose.test.yaml up -d --wait postgres`. Provisioned Identity and Authorization with the fixture PostgreSQL operator. Staged `fp-identity` from the new image and `fp-authorization` from `fuzzypeanut-authorization:prd0004-org-add` under `/app` in the pinned Python container described in the [foundation verification](verification-prd-0002.md#rust-provider-verification).

Installed the hashed fixture wheels with `python -m pip install --disable-pip-version-check --no-cache-dir --no-index --find-links=/wheels --require-hashes -r /tests/requirements.lock --target /tmp/deps` and ran `PYTHONPATH=/tmp/deps python -B /tests/conformance.py` with the Identity test directory mounted at `/tests`. The suite exited 0. It verified denied establishment, lookup and delegation during suspension, denied restoration without a recovery binding, fresh authentication with the same actor UUID, continued denial of old handles after restoration, and one journal entry for each successful transition.

## Group permission review

Provision `platform.groups.permissions.read` through the Authorization installation ceiling, organization policy, and exact organization resource entitlement. The administrative Shell lists groups under that grant and reads one selected group's explicit rules from the current policy snapshot.

```sh
docker build -t fuzzypeanut-authorization:prd0004-group-permissions components/authorization
docker build -t fuzzypeanut-gateway:prd0004-group-permissions components/gateway
docker build --build-arg FP_GATEWAY_IMAGE=fuzzypeanut-gateway:prd0004-group-permissions \
  -t fuzzypeanut-shell:prd0004-group-permissions -f components/shell/Dockerfile .
docker build -t fuzzypeanut-shell-browser:prd0004-group-permissions \
  -f components/shell/tests/Dockerfile components/shell
export FP_TEST_ADMIN_SHELL=1 FP_TEST_GROUP_MEMBERSHIP=1
export FP_TEST_IDENTITY_IMAGE=fuzzypeanut-identity:prd0004-account-lifecycle
export FP_TEST_AUTHORIZATION_IMAGE=fuzzypeanut-authorization:prd0004-group-permissions
export FP_TEST_SHELL_IMAGE=fuzzypeanut-shell:prd0004-group-permissions
export FP_TEST_BROWSER_IMAGE=fuzzypeanut-shell-browser:prd0004-group-permissions
export FP_TEST_REGISTRY_IMAGE=fuzzypeanut-registry:prd0004-bindings-final
export FP_TEST_AUDIT_IMAGE=fuzzypeanut-audit:prd0004
bash components/shell/tests/run-browser.sh
FP_TEST_ADMIN_K3S=1 bash components/shell/tests/run-browser.sh
```

The AMD64 Compose and Restricted K3s Gateway Chromium runs both exited 0. Both displayed explicit allow and deny rules, returned 404 for a missing group, and denied cross-tenant and ordinary-member requests with 403. The existing group membership suite also passed through both Gateways. The Shell container build ran `svelte-check` with zero errors and warnings. The pinned Python 3.13 fixture image with `openapi-spec-validator==0.7.2` returned OK for `python -m openapi_spec_validator /contracts/shell/v1.openapi.yaml`.

## Native account suspension and restoration

The browser and the protected operator share Identity's account status transition. The administrative Gateway uses a dedicated admitted workload key, while Identity verifies the operator-provisioned installation role against the current session. Accounts enrolled in that role require the operator recovery path.

```sh
docker build -t fuzzypeanut-identity:prd0004-native-accounts-reviewed components/identity
docker build -t fuzzypeanut-gateway:prd0004-native-accounts components/gateway
docker build --build-arg FP_GATEWAY_IMAGE=fuzzypeanut-gateway:prd0004-native-accounts \
  -t fuzzypeanut-shell:prd0004-native-accounts -f components/shell/Dockerfile .
docker build -t fuzzypeanut-shell-browser:prd0004-native-accounts \
  -f components/shell/tests/Dockerfile components/shell
export FP_TEST_ADMIN_SHELL=1 FP_TEST_ACCOUNT_ADMIN=1
export FP_TEST_IDENTITY_IMAGE=fuzzypeanut-identity:prd0004-native-accounts-reviewed
export FP_TEST_AUTHORIZATION_IMAGE=fuzzypeanut-authorization:prd0004-group-permissions
export FP_TEST_SHELL_IMAGE=fuzzypeanut-shell:prd0004-native-accounts
export FP_TEST_BROWSER_IMAGE=fuzzypeanut-shell-browser:prd0004-native-accounts
export FP_TEST_REGISTRY_IMAGE=fuzzypeanut-registry:prd0004-bindings-final
export FP_TEST_AUDIT_IMAGE=fuzzypeanut-audit:prd0004
bash components/shell/tests/run-browser.sh
FP_TEST_ADMIN_K3S=1 bash components/shell/tests/run-browser.sh
```

The Shell container build ran `svelte-check` with zero errors and warnings. In the pinned Python fixture image, `python -m openapi_spec_validator /contracts/shell/v1.openapi.yaml` with `openapi-spec-validator==0.7.2` returned OK.

The AMD64 Compose and Restricted K3s Gateway Chromium runs both exited 0. They verified confirmation and cancellation, denied ordinary members and foreign-origin requests, protected administrator accounts, accepted an exact replay, rejected changed and stale requests, invalidated the affected existing session and permitted fresh authentication with the same actor UUID after restoration. Identity recorded exactly one receipt and canonical actor for each successful transition.

The standalone Identity suite also exited 0 with the reviewed image and an independent disposable PostgreSQL project. It used the hash-locked wheel procedure from the [operator verification](#account-suspension-and-restoration) and ran `PYTHONPATH=/tmp/deps python -B /tests/conformance.py`. It covered the shared operator transition, absent recovery bindings, session and delegation revocation, workload-key withdrawal and database least privilege.

## Native canonical account creation

The workflow uses the existing administrative origin, admitted Gateway signer and installation account administrator role. Identity's protected operator and native API share the account creation function. The Chromium fixture creates the account, retries the exact command, rejects a changed request, and looks up the returned canonical ID. The database fixture verifies the creator and target, one durable receipt, and the absence of a provider binding or organization membership.

```sh
docker build -t fuzzypeanut-identity:prd0004-create components/identity
docker build -t fuzzypeanut-gateway:prd0004-create components/gateway
docker build --build-arg FP_GATEWAY_IMAGE=fuzzypeanut-gateway:prd0004-create \
  -t fuzzypeanut-shell:prd0004-create -f components/shell/Dockerfile .
docker build -t fuzzypeanut-shell-browser:prd0004-create \
  -f components/shell/tests/Dockerfile components/shell
export FP_TEST_ADMIN_SHELL=1 FP_TEST_ACCOUNT_ADMIN=1
export FP_TEST_IDENTITY_IMAGE=fuzzypeanut-identity:prd0004-create
export FP_TEST_AUTHORIZATION_IMAGE=fuzzypeanut-authorization:prd0004-group-permissions
export FP_TEST_SHELL_IMAGE=fuzzypeanut-shell:prd0004-create
export FP_TEST_BROWSER_IMAGE=fuzzypeanut-shell-browser:prd0004-create
export FP_TEST_REGISTRY_IMAGE=fuzzypeanut-registry:prd0004-bindings-final
export FP_TEST_AUDIT_IMAGE=fuzzypeanut-audit:prd0004
bash components/shell/tests/run-browser.sh
FP_TEST_ADMIN_K3S=1 bash components/shell/tests/run-browser.sh
```

Both AMD64 Chromium runs exited 0. Both verified creation and lookup, exact replay, changed-request rejection, and ordinary-member and foreign-origin denial. PostgreSQL recorded one creator-attributed receipt and no provider binding or organization membership for the new account. The existing native suspension and restoration checks passed in the same runs. The Shell build reported zero Svelte errors or warnings. `python -m openapi_spec_validator /contracts/shell/v1.openapi.yaml` returned OK in the pinned validator fixture.

## Native recovery-code rotation

```sh
docker build -t fuzzypeanut-fp-auth:prd0004-recovery components/fp-auth
docker build -t fuzzypeanut-identity:prd0004-recovery components/identity
docker build -t fuzzypeanut-gateway:prd0004-recovery components/gateway
docker build --build-arg FP_GATEWAY_IMAGE=fuzzypeanut-gateway:prd0004-recovery \
  -t fuzzypeanut-shell:prd0004-recovery -f components/shell/Dockerfile .
docker build -t fuzzypeanut-shell-browser:prd0004-recovery \
  -f components/shell/tests/Dockerfile components/shell
export FP_TEST_ADMIN_SHELL=1 FP_TEST_ROTATE_RECOVERY=1
export FP_TEST_AUTH_IMAGE=fuzzypeanut-fp-auth:prd0004-recovery
export FP_TEST_IDENTITY_IMAGE=fuzzypeanut-identity:prd0004-recovery
export FP_TEST_AUTHORIZATION_IMAGE=fuzzypeanut-authorization:prd0004-group-permissions
export FP_TEST_SHELL_IMAGE=fuzzypeanut-shell:prd0004-recovery
export FP_TEST_BROWSER_IMAGE=fuzzypeanut-shell-browser:prd0004-recovery
export FP_TEST_REGISTRY_IMAGE=fuzzypeanut-registry:prd0004-bindings-final
export FP_TEST_AUDIT_IMAGE=fuzzypeanut-audit:prd0004
bash components/shell/tests/run-browser.sh
FP_TEST_ADMIN_K3S=1 bash components/shell/tests/run-browser.sh
```

Both AMD64 Chromium runs exited 0. They denied foreign origins, wrong passwords and credentials for an account other than the one bound to the browser session. The native modal showed eight replacements once, an unused old code failed, and a replacement signed in as the same actor once. The fixture found one credential rotation event for the verified local account. The Shell build reported zero Svelte errors and warnings, and `python -m openapi_spec_validator /contracts/shell/v1.openapi.yaml` returned OK in the pinned validator fixture.

## Native initial enrollment

```sh
for service in fp-auth identity gateway; do
  docker build -t "fuzzypeanut-$service:prd0004-enrollment" "components/$service"
done
docker build --build-arg FP_GATEWAY_IMAGE=fuzzypeanut-gateway:prd0004-enrollment \
  -t fuzzypeanut-shell:prd0004-enrollment -f components/shell/Dockerfile .
docker build -t fuzzypeanut-shell-browser:prd0004-enrollment \
  -f components/shell/tests/Dockerfile components/shell
export FP_TEST_ADMIN_SHELL=1 FP_TEST_ACCOUNT_ADMIN=1 FP_TEST_ENROLLMENT=1
export FP_TEST_AUTH_IMAGE=fuzzypeanut-fp-auth:prd0004-enrollment
export FP_TEST_IDENTITY_IMAGE=fuzzypeanut-identity:prd0004-enrollment
export FP_TEST_SHELL_IMAGE=fuzzypeanut-shell:prd0004-enrollment
export FP_TEST_BROWSER_IMAGE=fuzzypeanut-shell-browser:prd0004-enrollment
export FP_TEST_AUTHORIZATION_IMAGE=fuzzypeanut-authorization:prd0004-group-permissions
export FP_TEST_REGISTRY_IMAGE=fuzzypeanut-registry:prd0004-bindings-final
export FP_TEST_AUDIT_IMAGE=fuzzypeanut-audit:prd0004
bash components/shell/tests/run-browser.sh
FP_TEST_ADMIN_K3S=1 bash components/shell/tests/run-browser.sh
```

Both AMD64 Chromium runs exited 0. They verified invitation issuance and replay, denied an ordinary member and a foreign origin, rejected an invalid invitation and an occupied login, and rejected credential replay after successful enrollment. The recipient signed in under the original canonical actor. The independently queried databases recorded one invitation, binding and credential enrollment with no implicit organization membership. Compose configuration and strict Helm lint accepted the enrollment setting. The Shell container reported zero Svelte errors and warnings.

## Application role assignment and resource entitlements

```sh
docker build -t fuzzypeanut-authorization:prd0004-access components/authorization
docker build -t fuzzypeanut-gateway:prd0004-access components/gateway
docker build --build-arg FP_GATEWAY_IMAGE=fuzzypeanut-gateway:prd0004-access \
  -t fuzzypeanut-shell:prd0004-access-reviewed -f components/shell/Dockerfile .
docker build -t fuzzypeanut-shell-browser:prd0004-access-reviewed \
  -f components/shell/tests/Dockerfile components/shell
export FP_TEST_ADMIN_SHELL=1 FP_TEST_APPLICATION_ACCESS=1
export FP_TEST_AUTH_IMAGE=fuzzypeanut-fp-auth:prd0004-enrollment
export FP_TEST_IDENTITY_IMAGE=fuzzypeanut-identity:prd0004-enrollment
export FP_TEST_AUTHORIZATION_IMAGE=fuzzypeanut-authorization:prd0004-access
export FP_TEST_SHELL_IMAGE=fuzzypeanut-shell:prd0004-access-reviewed
export FP_TEST_BROWSER_IMAGE=fuzzypeanut-shell-browser:prd0004-access-reviewed
export FP_TEST_REGISTRY_IMAGE=fuzzypeanut-registry:prd0004-bindings-final
export FP_TEST_AUDIT_IMAGE=fuzzypeanut-audit:prd0004
bash components/shell/tests/run-browser.sh
FP_TEST_ADMIN_K3S=1 bash components/shell/tests/run-browser.sh
```

Both AMD64 Chromium runs exited 0. They assigned and removed an existing application role and granted and withdrew an exact resource entitlement from the native Shell. The Authority API returned allow after the grant and deny after withdrawal. The fixtures rejected grants outside the administrator's authority, a role assignment that would have exposed another resource, reserved administrative roles, cross-tenant and ordinary-member operations, foreign-origin writes, stale revisions and changed replays. Exact replay preserved the original revision and each successful change recorded one canonical actor-attributed journal entry. The Shell type check passed with zero errors and warnings. OpenAPI validation returned OK.

## Native password changes and application role definitions

```sh
docker build -t fuzzypeanut-fp-auth:prd0004-password components/fp-auth
docker build -t fuzzypeanut-authorization:prd0004-role-rules components/authorization
docker build -t fuzzypeanut-gateway:prd0004-password components/gateway
docker build --build-arg FP_GATEWAY_IMAGE=fuzzypeanut-gateway:prd0004-password \
  -t fuzzypeanut-shell:prd0004-password-roles -f components/shell/Dockerfile .
docker build -t fuzzypeanut-shell-browser:prd0004-password-roles \
  -f components/shell/tests/Dockerfile components/shell
export FP_TEST_ADMIN_SHELL=1 FP_TEST_IDENTITY_IMAGE=fuzzypeanut-identity:prd0004-enrollment
export FP_TEST_SHELL_IMAGE=fuzzypeanut-shell:prd0004-password-roles
export FP_TEST_BROWSER_IMAGE=fuzzypeanut-shell-browser:prd0004-password-roles
export FP_TEST_REGISTRY_IMAGE=fuzzypeanut-registry:prd0004-bindings-final
export FP_TEST_AUDIT_IMAGE=fuzzypeanut-audit:prd0004
FP_TEST_CHANGE_PASSWORD=1 FP_TEST_AUTH_IMAGE=fuzzypeanut-fp-auth:prd0004-password \
  FP_TEST_AUTHORIZATION_IMAGE=fuzzypeanut-authorization:prd0004-access bash components/shell/tests/run-browser.sh
FP_TEST_APPLICATION_ACCESS=1 FP_TEST_AUTH_IMAGE=fuzzypeanut-fp-auth:prd0004-enrollment \
  FP_TEST_AUTHORIZATION_IMAGE=fuzzypeanut-authorization:prd0004-role-rules bash components/shell/tests/run-browser.sh
```

Both commands also passed with `FP_TEST_ADMIN_K3S=1`. Chromium verified session-bound password change, denied foreign origins and wrong credentials, then authenticated the same canonical actor with the new password after rejecting the old password. The database recorded one password-change event. Role editing added and removed a rule on an unassigned role and rejected changes to assigned and protected roles or above the policy ceiling. Both runs retained the application access suite's live authorization, cross-tenant denial, revision and replay cases, and one attributed journal entry per successful write.

## Protected account administrator management

```sh
for service in fp-auth identity gateway; do
  docker build -t "fuzzypeanut-$service:prd0004-admin-role" "components/$service"
done
docker build --build-arg FP_GATEWAY_IMAGE=fuzzypeanut-gateway:prd0004-admin-role \
  -t fuzzypeanut-shell:prd0004-admin-role -f components/shell/Dockerfile .
docker build -t fuzzypeanut-shell-browser:prd0004-admin-role-reviewed \
  -f components/shell/tests/Dockerfile components/shell
export FP_TEST_ADMIN_SHELL=1 FP_TEST_PROTECTED_ROLES=1
export FP_TEST_AUTH_IMAGE=fuzzypeanut-fp-auth:prd0004-admin-role
export FP_TEST_IDENTITY_IMAGE=fuzzypeanut-identity:prd0004-admin-role
export FP_TEST_SHELL_IMAGE=fuzzypeanut-shell:prd0004-admin-role
export FP_TEST_BROWSER_IMAGE=fuzzypeanut-shell-browser:prd0004-admin-role-reviewed
export FP_TEST_AUTHORIZATION_IMAGE=fuzzypeanut-authorization:prd0004-role-rules
export FP_TEST_REGISTRY_IMAGE=fuzzypeanut-registry:prd0004-bindings-final
export FP_TEST_AUDIT_IMAGE=fuzzypeanut-audit:prd0004
bash components/shell/tests/run-browser.sh
FP_TEST_ADMIN_K3S=1 bash components/shell/tests/run-browser.sh
```

Both AMD64 Chromium runs exited 0. A current operator-appointed account administrator used fresh local verification to appoint and then remove an administrator. The recipient's existing session immediately gained and lost account administration. Both runs denied appointment by the browser-appointed administrator and removal of a separate operator-appointed recovery account. Identity recorded both changes once with the canonical actor. The Shell reported zero Svelte errors and warnings, and the Shell OpenAPI contract validated.

## Passkey removal and organization authentication policy

```sh
docker build -t fuzzypeanut-fp-auth:prd0004-passkey-removal components/fp-auth
docker build -t fuzzypeanut-gateway:prd0004-passkey-removal components/gateway
docker build --build-arg FP_GATEWAY_IMAGE=fuzzypeanut-gateway:prd0004-passkey-removal \
  -t fuzzypeanut-shell:prd0004-passkey-removal -f components/shell/Dockerfile .
docker build -t fuzzypeanut-identity:prd0004-provider-policy components/identity
docker build -t fuzzypeanut-gateway:prd0004-provider-policy components/gateway
docker build --build-arg FP_GATEWAY_IMAGE=fuzzypeanut-gateway:prd0004-provider-policy \
  -t fuzzypeanut-shell:prd0004-provider-policy -f components/shell/Dockerfile .
docker build -t fuzzypeanut-shell-browser:prd0004-lifecycle-credential \
  -f components/shell/tests/Dockerfile components/shell
docker build -t fuzzypeanut-shell-browser:prd0004-provider-policy \
  -f components/shell/tests/Dockerfile components/shell
export FP_TEST_ADMIN_SHELL=1 FP_TEST_AUTHORIZATION_IMAGE=fuzzypeanut-authorization:prd0004-role-rules
export FP_TEST_REGISTRY_IMAGE=fuzzypeanut-registry:prd0004-bindings-final FP_TEST_AUDIT_IMAGE=fuzzypeanut-audit:prd0004
FP_TEST_REMOVE_PASSKEYS=1 FP_TEST_AUTH_IMAGE=fuzzypeanut-fp-auth:prd0004-passkey-removal \
  FP_TEST_IDENTITY_IMAGE=fuzzypeanut-identity:prd0004-admin-role FP_TEST_SHELL_IMAGE=fuzzypeanut-shell:prd0004-passkey-removal \
  FP_TEST_BROWSER_IMAGE=fuzzypeanut-shell-browser:prd0004-lifecycle-credential bash components/shell/tests/run-browser.sh
FP_TEST_PROVIDER_POLICY=1 FP_TEST_AUTH_IMAGE=fuzzypeanut-fp-auth:prd0004-admin-role \
  FP_TEST_IDENTITY_IMAGE=fuzzypeanut-identity:prd0004-provider-policy FP_TEST_SHELL_IMAGE=fuzzypeanut-shell:prd0004-provider-policy \
  FP_TEST_BROWSER_IMAGE=fuzzypeanut-shell-browser:prd0004-provider-policy bash components/shell/tests/run-browser.sh
```

Run the same commands with `FP_TEST_ADMIN_K3S=1` to exercise the Restricted K3s Gateway. The original organization policy run used a separately signed provider-bound test session. The follow-up below uses an independently running Dex server to establish the session through the browser.

Both AMD64 Compose and Restricted K3s Gateway Chromium runs passed. Passkey removal rejected a removed key and an outstanding registration, preserved password and TOTP access to the same account, and recorded one credential event. Organization policy rejected unauthorized, cross-organization, foreign-origin and stale or altered requests. Exact replay returned the recorded result. The fixture also verified exclusion and reinstatement of an already-issued external-provider session and rejection of a change that excluded the acting administrator's provider.

### Live OIDC discovery and organization policy

```sh
docker build -t fuzzypeanut-oidc-wrapper:prd0004-provider-discovery components/oidc-wrapper
docker build -t fuzzypeanut-gateway:prd0004-provider-discovery components/gateway
docker build --build-arg FP_GATEWAY_IMAGE=fuzzypeanut-gateway:prd0004-provider-discovery \
  -t fuzzypeanut-shell:prd0004-provider-discovery -f components/shell/Dockerfile .
docker build -t fuzzypeanut-shell-browser:prd0004-provider-discovery \
  -f components/shell/tests/Dockerfile components/shell
export FP_TEST_ADMIN_SHELL=1 FP_TEST_PROVIDER_POLICY=1
export FP_TEST_OIDC_IMAGE=fuzzypeanut-oidc-wrapper:prd0004-provider-discovery
export FP_TEST_AUTH_IMAGE=fuzzypeanut-fp-auth:prd0004-admin-role
export FP_TEST_IDENTITY_IMAGE=fuzzypeanut-identity:prd0004-provider-policy
export FP_TEST_AUTHORIZATION_IMAGE=fuzzypeanut-authorization:prd0004-role-rules
export FP_TEST_SHELL_IMAGE=fuzzypeanut-shell:prd0004-provider-discovery
export FP_TEST_BROWSER_IMAGE=fuzzypeanut-shell-browser:prd0004-provider-discovery
export FP_TEST_REGISTRY_IMAGE=fuzzypeanut-registry:prd0004-bindings-final
export FP_TEST_AUDIT_IMAGE=fuzzypeanut-audit:prd0004
bash components/shell/tests/run-browser.sh
FP_TEST_ADMIN_K3S=1 bash components/shell/tests/run-browser.sh
```

The Dex sign-in exchanges a real authorization code through the wrapper and yields a platform session. The test checks access to organization policy using that same session before exclusion, after exclusion, and after reinstatement. The fixture still provisions its provider registration and canonical binding through the protected Identity operator.

Both AMD64 Compose and Restricted K3s Gateway Chromium runs passed. The Shell reported successful discovery against Dex and rejected the unprivileged user, a foreign origin and a request-supplied issuer. The real Dex-issued session lost and regained access on the same organization, and the two policy changes retained canonical actor attribution. The updated Shell OpenAPI contract passed `openapi-spec-validator==0.7.2`.

### Native federated account linking

```sh
docker build -t fuzzypeanut-identity:prd0004-federated-link components/identity
docker build -t fuzzypeanut-oidc-wrapper:prd0004-federated-link components/oidc-wrapper
docker build -t fuzzypeanut-gateway:prd0004-federated-link components/gateway
docker build --build-arg FP_GATEWAY_IMAGE=fuzzypeanut-gateway:prd0004-federated-link \
  -t fuzzypeanut-shell:prd0004-federated-link -f components/shell/Dockerfile .
docker build -t fuzzypeanut-shell-browser:prd0004-federated-link \
  -f components/shell/tests/Dockerfile components/shell
export FP_TEST_ADMIN_SHELL=1 FP_TEST_PROVIDER_POLICY=1 FP_TEST_PROVIDER_LINK=1
export FP_TEST_OIDC_IMAGE=fuzzypeanut-oidc-wrapper:prd0004-federated-link
export FP_TEST_AUTH_IMAGE=fuzzypeanut-fp-auth:prd0004-admin-role
export FP_TEST_IDENTITY_IMAGE=fuzzypeanut-identity:prd0004-federated-link
export FP_TEST_AUTHORIZATION_IMAGE=fuzzypeanut-authorization:prd0004-role-rules
export FP_TEST_SHELL_IMAGE=fuzzypeanut-shell:prd0004-federated-link
export FP_TEST_BROWSER_IMAGE=fuzzypeanut-shell-browser:prd0004-federated-link
export FP_TEST_REGISTRY_IMAGE=fuzzypeanut-registry:prd0004-bindings-final
export FP_TEST_AUDIT_IMAGE=fuzzypeanut-audit:prd0004
bash components/shell/tests/run-browser.sh
FP_TEST_ADMIN_K3S=1 bash components/shell/tests/run-browser.sh
```

The deployment registers and enables the Dex adapter and leaves the upstream account unbound. The browser starts a link from the existing account, authenticates at Dex, then signs in again in an independent browser context and checks the canonical actor. PostgreSQL evidence checks that one binding and one journal entry committed.

Both AMD64 Compose and Restricted K3s Gateway Chromium runs passed. The tests denied unauthenticated initiation, a foreign origin, a substituted platform session and a second account's attempt to link the same Dex identity. A successful link preserved the original platform session cookie. A separate Compose run with `FP_TEST_PROVIDER_LINK=0` passed using a binding created by the protected operator. The updated Shell OpenAPI document passed `openapi-spec-validator==0.7.2`.

### Native federated account unlinking

Repeat the linking commands with the `prd0004-federated-unlink` image tag for Identity, OIDC wrapper, Shell and browser, and use `fuzzypeanut-gateway:prd0004-federated-unlink-final` as the Shell build input. Keep the three test flags enabled. The test starts unlinking through the external provider first and confirms that the binding and session survive the denial. It then starts unlinking from the same actor's native session, authenticates at Dex, and verifies that both an existing Dex platform session and a subsequent Dex sign-in are denied while the native session still resolves to the original actor.

Both AMD64 Compose and Restricted K3s Gateway Chromium runs passed. Each retained one retired binding and one attributed journal entry per link or unlink. The existing Identity `tests/conformance.py` suite passed against isolated TLS PostgreSQL provisioned with the first fixture credentials for both Identity and Authorization. It verified that a conflicting operator migration preserves the old binding and that a successful migration invalidates old sessions. Shell OpenAPI validation passed with `openapi-spec-validator==0.7.2`.

## Native plugin disablement

```sh
docker build -t fuzzypeanut-registry:prd0004-native-disable -f components/registry/Dockerfile .
docker build -t fuzzypeanut-gateway:prd0004-native-disable components/gateway
docker build --build-arg FP_GATEWAY_IMAGE=fuzzypeanut-gateway:prd0004-native-disable \
  -t fuzzypeanut-shell:prd0004-native-disable -f components/shell/Dockerfile .
docker build -t fuzzypeanut-shell-browser:prd0004-lifecycle-credential \
  -f components/shell/tests/Dockerfile components/shell
export FP_TEST_ADMIN_SHELL=1 FP_TEST_PLUGIN_DISABLE=1
export FP_TEST_AUTH_IMAGE=fuzzypeanut-fp-auth:prd0004-admin-role
export FP_TEST_IDENTITY_IMAGE=fuzzypeanut-identity:prd0004-provider-policy
export FP_TEST_AUTHORIZATION_IMAGE=fuzzypeanut-authorization:prd0004-role-rules
export FP_TEST_SHELL_IMAGE=fuzzypeanut-shell:prd0004-native-disable
export FP_TEST_BROWSER_IMAGE=fuzzypeanut-shell-browser:prd0004-lifecycle-credential
export FP_TEST_REGISTRY_IMAGE=fuzzypeanut-registry:prd0004-native-disable
export FP_TEST_AUDIT_IMAGE=fuzzypeanut-audit:prd0004
bash components/shell/tests/run-browser.sh
FP_TEST_ADMIN_K3S=1 bash components/shell/tests/run-browser.sh
```

The fixture uses a signed candidate and a fixture runtime observation to verify withdrawal at the live Registry authority. Service-owned data retention was previously verified through the protected operator lifecycle path.

Both AMD64 Compose and Restricted K3s Gateway Chromium runs passed. They verified cancellation, current grants, cross-organization denial, rejection of the route-only Registry key, stale and exact replay behavior, one actor-attributed receipt, withdrawal of activation, and retention of the staged artifact. The isolated PostgreSQL Registry conformance run passed with `FP_TEST_CATALOG=1 FP_TEST_RELEASE_CHANGE=1 FP_TEST_HANDOFF=1`. The Shell OpenAPI document passed `openapi-spec-validator==0.7.2`.

### Native retained uninstall

```sh
docker build -t fuzzypeanut-registry:prd0004-retained-uninstall-final -f components/registry/Dockerfile .
docker build -t fuzzypeanut-gateway:prd0004-retained-uninstall components/gateway
docker build --build-arg FP_GATEWAY_IMAGE=fuzzypeanut-gateway:prd0004-retained-uninstall \
  -t fuzzypeanut-shell:prd0004-retained-uninstall -f components/shell/Dockerfile .
docker build -t fuzzypeanut-shell-browser:prd0004-retained-uninstall \
  -f components/shell/tests/Dockerfile components/shell
export FP_TEST_ADMIN_SHELL=1 FP_TEST_PLUGIN_DISABLE=1 FP_TEST_PLUGIN_UNINSTALL=1
export FP_TEST_AUTH_IMAGE=fuzzypeanut-fp-auth:prd0004-admin-role
export FP_TEST_IDENTITY_IMAGE=fuzzypeanut-identity:prd0004-federated-unlink
export FP_TEST_AUTHORIZATION_IMAGE=fuzzypeanut-authorization:prd0004-role-rules
export FP_TEST_OIDC_IMAGE=fuzzypeanut-oidc-wrapper:prd0004-federated-unlink
export FP_TEST_AUDIT_IMAGE=fuzzypeanut-audit:prd0004
export FP_TEST_REGISTRY_IMAGE=fuzzypeanut-registry:prd0004-retained-uninstall-final
export FP_TEST_SHELL_IMAGE=fuzzypeanut-shell:prd0004-retained-uninstall
export FP_TEST_BROWSER_IMAGE=fuzzypeanut-shell-browser:prd0004-retained-uninstall
bash components/shell/tests/run-browser.sh
FP_TEST_ADMIN_K3S=1 bash components/shell/tests/run-browser.sh
```

The Shell fixture records cleanup through the protected observation command. The additional live Compose workflow runs the existing controller against a digest-pinned OCI artifact and uses Chromium for the native uninstall request before and after actual runtime cleanup. Stage the ingress fixture's OCI blobs and digest as in the [controller browser evidence](evidence/prd-0004/controller-browser/README.md), keep the image settings above, and run:

```sh
FP_TEST_K3S=0 FP_TEST_CONNECTED=1 FP_TEST_LIVE_READINESS=1 FP_TEST_LIVE_INGRESS=1 \
  FP_TEST_LIVE_NATIVE_UNINSTALL=1 FP_TEST_LIVE_UNINSTALL=1 FP_TEST_DATA_RETENTION=1 \
  FP_TEST_CONTROLLER_IMAGE=fuzzypeanut-deployment-controller:prd0003-ready-retry \
  bash components/deployment-controller/tests/live_automatic_compose.sh
```

The AMD64 Compose and Restricted K3s Gateway Shell fixtures passed denial, cancellation, cleanup gating, exact replay and resumption after reload. Each recorded one attributed request and one attributed completion. The live AMD64 Compose controller run passed from signed artifact and real activation through protected disablement, browser uninstall request, controller-owned workload cleanup, browser completion and fresh fenced reinstallation through the protected operator. The independent application database record remained present. The browser used a real Identity session issued by the test deployment's admitted fixture provider. Shell OpenAPI validation passed with `openapi-spec-validator==0.7.2`.

### Native signed plugin admission

```sh
docker build -t fuzzypeanut-registry:prd0004-native-admission -f components/registry/Dockerfile .
docker build -t fuzzypeanut-gateway:prd0004-native-admission components/gateway
docker build --build-arg FP_GATEWAY_IMAGE=fuzzypeanut-gateway:prd0004-native-admission \
  -t fuzzypeanut-shell:prd0004-native-admission -f components/shell/Dockerfile .
docker build -t fuzzypeanut-shell-browser:prd0004-native-admission \
  -f components/shell/tests/Dockerfile components/shell
export FP_TEST_ADMIN_SHELL=1 FP_TEST_PLUGIN_DISABLE=1 FP_TEST_PLUGIN_ADMISSION=1
export FP_TEST_REGISTRY_IMAGE=fuzzypeanut-registry:prd0004-native-admission
export FP_TEST_SHELL_IMAGE=fuzzypeanut-shell:prd0004-native-admission
export FP_TEST_BROWSER_IMAGE=fuzzypeanut-shell-browser:prd0004-native-admission
export FP_TEST_AUTH_IMAGE=fuzzypeanut-fp-auth:prd0004-admin-role
export FP_TEST_IDENTITY_IMAGE=fuzzypeanut-identity:prd0004-federated-unlink
export FP_TEST_AUTHORIZATION_IMAGE=fuzzypeanut-authorization:prd0004-role-rules
export FP_TEST_OIDC_IMAGE=fuzzypeanut-oidc-wrapper:prd0004-federated-unlink
export FP_TEST_AUDIT_IMAGE=fuzzypeanut-audit:prd0004
bash components/shell/tests/run-browser.sh
FP_TEST_ADMIN_K3S=1 bash components/shell/tests/run-browser.sh
```

The test fixture signs a new release manifest for the locally staged `fuzzypeanut/prd0003-app-readiness:ingress` OCI artifact used by the [controller-browser qualification](evidence/prd-0004/controller-browser/README.md). The browser submits the signed document and Registry validates the real artifact bytes, stores the candidate and records the actor. Admission leaves the candidate unapproved. These runs exercise native admission and do not run the controller for the new candidate. The existing disablement test in the same browser runner uses a runtime observation fixture for a separate release.

Both AMD64 Compose and Restricted K3s Gateway browser runs passed. They denied malformed JSON, a tampered signature, missing OCI bytes, foreign-origin requests, cross-organization admission and an ordinary member. PostgreSQL recorded one actor-attributed admission despite exact replay, and no approval for the admitted candidate. The standalone Registry suite with `FP_TEST_CATALOG=1 FP_TEST_RELEASE_CHANGE=1 FP_TEST_HANDOFF=1` and Shell OpenAPI validation passed.

Separately, the live AMD64 Compose controller regression passed protected operator staging, approval and activation, durable cleanup, retained uninstall and fresh fenced execution against the updated Registry. The application data owner's database record survived. With the same prepared OCI fixture and Registry image, use `FP_TEST_K3S=0 FP_TEST_CONNECTED=1 FP_TEST_LIVE_READINESS=1 FP_TEST_LIVE_UNINSTALL=1 FP_TEST_DATA_RETENTION=1 FP_TEST_CONTROLLER_IMAGE=fuzzypeanut-deployment-controller:prd0003-ready-retry bash components/deployment-controller/tests/live_automatic_compose.sh`. This run uses the protected operator to install and activate the workload.

### Browser-driven installation with a live Compose controller

```sh
docker build -t fuzzypeanut-registry:prd0004-native-install-verified -f components/registry/Dockerfile .
docker build -t fuzzypeanut-gateway:prd0004-native-install components/gateway
docker build --build-arg FP_GATEWAY_IMAGE=fuzzypeanut-gateway:prd0004-native-install \
  -t fuzzypeanut-shell:prd0004-native-install-final -f components/shell/Dockerfile .
export FP_TEST_REGISTRY_IMAGE=fuzzypeanut-registry:prd0004-native-install-verified
export FP_TEST_SHELL_IMAGE=fuzzypeanut-shell:prd0004-native-install-final
export FP_TEST_BROWSER_IMAGE=fuzzypeanut-shell-browser:prd0004-native-admission
export FP_TEST_CONTROLLER_IMAGE=fuzzypeanut-deployment-controller:prd0003-ready-retry
export FP_TEST_IDENTITY_IMAGE=fuzzypeanut-identity:prd0004-federated-unlink
export FP_TEST_AUTHORIZATION_IMAGE=fuzzypeanut-authorization:prd0004-role-rules
FP_TEST_CONNECTED=1 FP_TEST_LIVE_READINESS=1 FP_TEST_LIVE_NATIVE_INSTALL=1 FP_TEST_K3S=0 \
  bash components/deployment-controller/tests/live_automatic_compose.sh
```

Set `FP_LIVE_BLOBS` and `FP_LIVE_IMAGE_FILE` for the same ingress fixture. Its test provider issues a real canonical platform session. Chromium submits and confirms the signed package, permissions and frontend consent on the administrative origin. After retrieving the existing fence, the protected harness projects workload credentials and invokes the existing controller and mTLS activation commands. A separate workspace origin then exercises application discovery, navigation, signed frontend mount and a real workload API call. The controller commands run in the protected test harness, as they do in the existing production-intended deployment boundary.

The final AMD64 Compose run passed. It denied missing permissions, omitted frontend consent, stale generations and a workspace-origin write. Exact replay returned the same accepted request. A running workload had no published route until readiness and activation. Chromium opened the application through navigation and verified the installation state had become active. The protected catalog, release-change and handoff regressions passed with `FP_TEST_CATALOG=1 FP_TEST_RELEASE_CHANGE=1 FP_TEST_HANDOFF=1` on the installation build. The final Shell build passed Svelte checks and the updated OpenAPI contract passed `openapi-spec-validator==0.7.2`.

### Unattended browser-requested plugin lifecycle

```sh
docker build -t fuzzypeanut-registry:prd0004-native-watch-final -f components/registry/Dockerfile .
docker build -t fuzzypeanut-deployment-controller:prd0004-native-watch components/deployment-controller
docker build --build-arg FP_GATEWAY_IMAGE=fuzzypeanut-gateway:prd0004-native-install \
  -t fuzzypeanut-shell:prd0004-native-watch -f components/shell/Dockerfile .
export FP_TEST_REGISTRY_IMAGE=fuzzypeanut-registry:prd0004-native-watch-final
export FP_TEST_CONTROLLER_IMAGE=fuzzypeanut-deployment-controller:prd0004-native-watch
export FP_TEST_SHELL_IMAGE=fuzzypeanut-shell:prd0004-native-watch
export FP_TEST_BROWSER_IMAGE=fuzzypeanut-shell-browser:prd0004-native-admission
export FP_TEST_IDENTITY_IMAGE=fuzzypeanut-identity:prd0004-federated-unlink
export FP_TEST_AUTHORIZATION_IMAGE=fuzzypeanut-authorization:prd0004-role-rules
export FP_TEST_CONNECTED=1 FP_TEST_LIVE_READINESS=1 FP_TEST_LIVE_NATIVE_INSTALL=1 FP_TEST_LIVE_NATIVE_WATCH=1
FP_TEST_K3S=0 FP_LIFECYCLE_SCREENSHOTS_DIR="$PWD/docs/evidence/prd-0004/plugin-lifecycle/screenshots" \
  bash components/deployment-controller/tests/live_automatic_compose.sh
FP_TEST_K3S=1 FP_LIVE_IMAGE_TAG=fuzzypeanut/prd0003-app-readiness:ingress \
  bash components/deployment-controller/tests/live_automatic_compose.sh
```

Use the same digest-bound `FP_LIVE_BLOBS` and `FP_LIVE_IMAGE_FILE` as the previous test. The harness provisions authorities, issues a fixture platform session and projects the exact workload credentials after the browser confirms the installation. Both watchers are already running before that confirmation. The harness inspects the recorded fence and asserts scope denial. The watchers independently perform deployment, running observation, readiness, activation and cleanup after browser disablement. The K3s activator runs separately in `fuzzypeanut-system` and the reconciler uses the Restricted controller service account. The Compose run also opens the signed application in the workspace and captures the lifecycle in both themes. [Screenshots](evidence/prd-0004/plugin-lifecycle/README.md)

The unattended Compose and live K3s runs passed. Registry denied the route-only key access to the controller queue and excluded the request from the other adapter's queue. Both watchers started before submission and processed the authorized browser request through real runtime execution, authenticated readiness and activation. Browser disablement led to exact workload cleanup and one durable observation for the target. The Compose browser run emitted sixteen distinct 1440×1000 screenshots. The Shell build and OpenAPI validation with `openapi-spec-validator==0.7.2` passed.

### Native plugin upgrade, rollback and re-enablement

Build the Registry and Gateway as `prd0004-release-management` and build the Shell with `FP_GATEWAY_IMAGE=fuzzypeanut-gateway:prd0004-release-management`. Select those Registry and Shell image tags in the unattended verification commands above. Also stage the independently digest-pinned `fuzzypeanut/prd0003-app-readiness:upgrade` image using the same OCI extraction procedure. Set `FP_LIVE_UPGRADE_BLOBS`, `FP_LIVE_UPGRADE_IMAGE_FILE`, `FP_LIVE_UPGRADE_IMAGE_TAG=fuzzypeanut/prd0003-app-readiness:upgrade` and `FP_TEST_LIVE_NATIVE_RELEASES=1` before running the live fixture. The fixture projects execution-specific workload credentials, as in the earlier installation run.

Chromium reviews signed permission descriptions and explicit same-origin frontend consent, then confirms each release. Registry retains the signed manifest's application name and publisher identifier. Technical details remain available on demand. The deployment harness verifies the exact active image and terminal predecessor cleanup after each transition.

The live Compose and Restricted K3s runs passed upgrade to 1.3.0, rollback to previously activated 1.2.3-rc.1+test.01, disablement and re-enablement of 1.2.3-rc.1+test.01. Both runs checked the digest-pinned images, fresh readiness challenges, authenticated route binding, and predecessor cleanup before activation. The fixture projected execution-specific workload credentials and admitted their readiness keys. The controller and activation worker handled the lifecycle after approval. Chromium also checked that missing grants, omitted frontend consent, stale generations and cross-origin requests were rejected. The protected Registry operator contract tests, Shell build and OpenAPI validation, and Chromium admission, disablement and retained uninstall regression tests passed.

### Retained-data purge operator regression

The Registry's plan preparation and confirmation now take parsed values within the existing operator transaction. The independent owner authorization, maintenance login, and signed completion checks retain their existing boundary.

The live Compose operator regression exited 0. It rejected stale, altered and replayed confirmation, and the independent owner rejected unauthorized access, a foreign scope and an active hold. The verified owner receipt unlocked reinstallation. Reinstallation created a fresh scope and left unrelated data intact.

Build with `docker build -f components/registry/Dockerfile -t fuzzypeanut-registry:prd0004-purge-reuse .`. Stage the pinned ingress OCI image as in the live lifecycle verification and set `FP_LIVE_BLOBS` and `FP_LIVE_IMAGE_FILE`. Run the operator regression with `FP_TEST_REGISTRY_IMAGE=fuzzypeanut-registry:prd0004-purge-reuse FP_TEST_CONTROLLER_IMAGE=fuzzypeanut-deployment-controller:prd0004-native-watch FP_TEST_LIVE_PURGE=1 FP_TEST_LIVE_UNINSTALL=1 FP_TEST_DATA_RETENTION=1 FP_TEST_CONNECTED=1 FP_TEST_LIVE_READINESS=1 FP_TEST_K3S=0 bash components/deployment-controller/tests/live_automatic_compose.sh`. The test uses the independent PostgreSQL data owner fixture. [PRD 0003 owner path](evidence/prd-0003/purge/README.md)

### Native retained-data purge

The administrative Gateway checks the current organization-scoped `platform.plugins.purge` grant and signs the exact request for Registry. Registry checks the admitted administrative key again at the database boundary and attributes preparation and confirmation to the canonical actor. Confirmation consumes the exact reviewed, time-limited plan. The independent data owner separately grants and executes deletion. Registry reports completion after verifying the owner's signed receipt.

Build Registry, Gateway and Shell with tag `prd0004-native-purge`. Use the existing controller, browser and authority fixture images from native installation and retained uninstall. Stage the pinned ingress OCI fixture and use the retained-data operator command above with `FP_TEST_REGISTRY_IMAGE=fuzzypeanut-registry:prd0004-native-purge`, `FP_TEST_SHELL_IMAGE=fuzzypeanut-shell:prd0004-native-purge`, `FP_TEST_LIVE_NATIVE_UNINSTALL=1` and `FP_TEST_LIVE_INGRESS=1`. The fixture supplies test workload credentials, an Identity session and the independent owner's co-authorization. The browser performs purge preparation and explicit confirmation, and observes Registry's receipt-backed status.

Chromium on live AMD64 Compose verified cancellation, the separate purge grant, cross-organization and foreign-origin denial, rejection of a stale generation, explicit consent, confirmation replay denial, and the transition from confirmed to receipt-verified. The owner fixture enforced holds and scope restrictions, preserved unrelated records and verified reinstallation into a fresh scope. Shell type checking and OpenAPI validation passed.

The protected operator regression also exited 0 against the same `prd0004-native-purge` Registry build, covering the original PRD 0003 confirmation and owner receipt behavior after the browser and operator paths began sharing one transaction operation.

#### Restricted K3s native purge

Repeat the native purge command with `FP_TEST_K3S=1` and `FP_LIVE_IMAGE_TAG=fuzzypeanut/prd0003-app-readiness:ingress`. The administrative Shell and Gateway run in a Restricted pod, and Chromium reaches them through the private fixture network. The workload and independent maintenance job run in separate Restricted namespaces. The fixture still issues the browser session, projects workload credentials for each execution, and co-authorizes scope deletion through the data owner's maintenance path.

The K3s run exited 0. It verified Kubernetes-targeted retained uninstall, cleanup of the deployment, pods and service, denial with an uninstall-only grant, explicit browser confirmation, stale and replayed request denial, and the receipt-backed completion state. The separate owner rejected unauthorized, held and foreign scopes. Reinstallation used a fresh execution fence and a new retained data scope. The fixture projected fresh execution-bound credentials for the reinstalled workload.

### Native application configuration

The workspace Shell renders the application-owned v1 settings schema for a signed configuration route. The Gateway checks both registered methods and uses the normal session, origin, route, readiness and scoped delegation checks on requests. The application owns validation and persistence. Configuration does not pass through the administration origin.

Build the Registry as `prd0004-plugin-config-final` and Gateway and Shell as `prd0004-plugin-config`. Build the browser fixture with `docker build -f components/shell/tests/Dockerfile -t fuzzypeanut-shell-browser:prd0004-plugin-config components/shell`. Run `bash components/shell/tests/run-browser.sh` with `FP_TEST_PLUGIN_CONFIGURATION=1`, the matching Registry, Shell and browser tags, and the PRD 0004 Identity, Authorization and Audit fixtures.

The signed application fixture uses its own SQLite store. Chromium saved a settings edit and reloaded the persisted value. It exercised a successful exact retry, stale revision denial, application-side schema and secret reference rejection, and cross-organization denial. The owner verifies the delegated actor and journals the write with the settings transaction. The fixture supplies a synthetic runtime observation as in the existing Shell suite. The generic form covers the scalar fields defined in the v1 profile. That contract, application configuration v1, was removed on 2026-12-28 in favor of [settings v1](../contracts/settings/README.md).

### Browser pre-activation provider sign-in test

The administrative Shell starts a test of the deployment-configured OIDC adapter only after current organization authorization and Identity's installation account administrator check. The adapter uses its existing pinned discovery, authorization code, S256 PKCE, nonce and ID token validation. The test state is single-use and bound to the initiating browser session. A successful callback clears the flow cookie and returns a test result. Identity still owns provider activation and bindings.

Build the OIDC adapter, Gateway and Shell with tag `prd0004-provider-test`. Build Chromium with `docker build -f components/shell/tests/Dockerfile -t fuzzypeanut-shell-browser:prd0004-provider-test-final components/shell`. Run `bash components/shell/tests/run-browser.sh` with `FP_TEST_ADMIN_SHELL=1 FP_TEST_PROVIDER_POLICY=1 FP_TEST_PROVIDER_LINK=1`, the corresponding OIDC, Shell and browser image tags, and the PRD 0004 authority images. Set `FP_TEST_ADMIN_K3S=1` for the Restricted K3s Gateway.

The fixture uses the protected Identity operator to disable the configured provider before the test and re-enable it for the existing policy and account-link regressions. Chromium completes a real Dex sign-in with the provider disabled, preserves the existing platform cookie and rejects callback replay. The fixture checks that no platform session or binding was created and that the provider stayed disabled. Fresh browser configuration, activation and binding migration are separate open requirements.

The AMD64 Compose and Restricted K3s Gateway browser runs exited 0. Both denied ordinary-member, cross-organization and foreign-origin initiation and rejected an issuer supplied by the browser. Existing discovery, organization policy, linking and unlinking regressions passed. Shell type checking and Shell OpenAPI validation passed.

### Native OIDC profile staging and activation

The administrative Shell stages the profile from the deployment-approved adapter. Identity registers it disabled. The Gateway checks distinct organization grants for configuration and activation, and Identity checks current installation account administrator status. The browser confirmation carries the reviewed provider revision and a request ID. Identity matches a recent adapter-signed test to the current session, disabled provider revision and running adapter profile before applying the existing enable operation and recording actor attribution.

Run the pre-activation browser command with `FP_TEST_PROVIDER_ACTIVATION=1`. Build Identity with tag `prd0004-provider-activation-replay`, Chromium with `prd0004-provider-activation-verified`, and the OIDC adapter, Gateway and Shell with `prd0004-provider-activation`. Use the existing Authorization, Registry and Audit fixture images. The K3s run sets `FP_TEST_ADMIN_K3S=1` and runs the Shell Gateway in Kubernetes while the fixture authorities and Dex remain separate processes.

The approved issuer, TLS policy, client credentials and pinned network destination remain deployment-managed. The Shell stages and activates the pinned profile through the native path. A restart of the adapter invalidates outstanding test evidence for its previous profile.

AMD64 Compose and Restricted K3s Gateway Chromium runs exited 0. Both staged an initially absent provider, rejected a browser-supplied issuer, denied activation without a test, denied a cross-organization request and stale revision, completed real Dex authorization, and explicitly activated. Exact activation replay preserved one attributed receipt for each successful change. Existing sign-in, discovery, organization policy, linking and unlinking regressions passed. Shell type checking and Shell OpenAPI validation passed.

### Approved OIDC endpoint and credential references

Run the native staging and activation fixture with `FP_TEST_OIDC_PROFILE_CATALOG=1` and `prd0004-oidc-references` tags for Identity, the OIDC adapter, Shell and Chromium. The fixture provisions a confidential Dex client and an adapter-only mounted credential. The browser reviews the approved endpoint and credential aliases and uses the existing stage, test and activate flow. The fixture also tests unknown endpoint and credential references and checks that the browser response omits both the credential mount path and credential value. The catalog and profile selection remain deployment-managed. [Adapter deployment contract](../components/oidc-wrapper/README.md)

Both AMD64 Compose and Restricted K3s Gateway runs exited 0. They rejected unapproved and HTTP endpoints, unknown credential references and inline secrets. Chromium reviewed aliases without receiving the credential path or value, completed the confidential Dex flow, and explicitly activated the tested profile. Existing linking, unlinking, policy and replay tests also passed. Shell type checking and OpenAPI validation passed.

### Individual native passkey removal

The account credential panel lists opaque passkey management IDs and enrollment times after checking the exact current local-provider binding. Previously enrolled keys have an unknown enrollment time. Removing one key uses the existing fresh password and TOTP operation and advances the passkey generation so pending enrollments cannot restore a removed credential. The transaction keeps the other enrolled keys and records an attributed removal event.

Build fp_auth, Gateway and Shell with tag `prd0004-single-passkey` and Chromium with tag `prd0004-single-passkey-verified`. Run `bash components/shell/tests/run-browser.sh` with the matching auth, Shell and browser images and `FP_TEST_ADMIN_SHELL=1 FP_TEST_REMOVE_PASSKEYS=1 FP_TEST_INDIVIDUAL_PASSKEY=1`. Use the Identity and OIDC images from the approved-reference test, plus the PRD 0004 Registry, Authorization and Audit fixture images. Set `FP_TEST_ADMIN_K3S=1` for the Restricted K3s Gateway. Chromium uses its virtual WebAuthn authenticator and real credential service. The Kubernetes fixture runs the Gateway in the cluster and credential authorities in separate fixture processes.

The AMD64 Compose and Restricted K3s Gateway suites both exited 0. Chromium enrolled two keys, removed one through the account panel, received 401 when signing in with the removed key, and signed in as the original actor with the other key. The inventory rejected an unmatched login. Both runs also passed the remove-all regression, including rejection of a pending registration, foreign-origin denial, and continued password and TOTP access. Each fixture verified one individual and one bulk removal event. Shell type checking and OpenAPI validation passed.

### Native enrollment QR and first administrator

The same native invitation flow displayed QR setup, the manual setup key and recovery codes in Chromium for disposable first-administrator and ordinary accounts. The first administrator chose a password, verified a TOTP and signed in to the canonical account. Identity recorded the invitation issue and redemption and assigned the protected administrator role. The ordinary run also checked invitation replay, sign-in-name conflict, canonical binding and account administration regression. No enrollment screenshots were captured.

```bash
export FP_TEST_ADMIN_SHELL=1 FP_TEST_ENROLLMENT=1
export FP_TEST_AUTH_IMAGE=fuzzypeanut-fp-auth:prd0004-single-passkey
export FP_TEST_IDENTITY_IMAGE=fuzzypeanut-identity:owner-browser-bootstrap
export FP_TEST_AUDIT_IMAGE=fuzzypeanut-audit:prd0004
export FP_TEST_OIDC_IMAGE=fuzzypeanut-oidc-wrapper:prd0004-oidc-references
export FP_TEST_REGISTRY_IMAGE=fuzzypeanut-registry:prd0004-plugin-config-final
export FP_TEST_SHELL_IMAGE=fuzzypeanut-shell:owner-enrollment-qr
export FP_TEST_BROWSER_IMAGE=fuzzypeanut-shell-browser:owner-bootstrap-qr-diag
export FP_TEST_AUTHORIZATION_IMAGE=fuzzypeanut-authorization:prd0004-role-rules
FP_TEST_BOOTSTRAP_ENROLLMENT=1 bash components/shell/tests/run-browser.sh
FP_TEST_ACCOUNT_ADMIN=1 bash components/shell/tests/run-browser.sh
```

Both browser runs exited zero. The offline CLI renderer was exercised with synthetic setup material. The owner-dev Identity migration and Shell update preserved the existing PostgreSQL volume and credentials. `bash components/deploy/owner-dev.sh health` returned success on both localhost origins. An owner scan and first sign-in on the persistent project still need owner confirmation. Organization-specific invitations, authenticator reset and replacement, and manual screen-reader qualification remain open.

### Current-build controlled development qualification

The owner approved the [controlled-development gate and transfer map](../prds/Done/0004-shell-design-sdks.md#controlled-development-integration). Manual screen-reader verification remains mandatory for release.

Built Gateway, Identity, fp_auth, Authorization, Audit, Registry, deployment controller and OIDC wrapper from `cd29c2e`, plus Shell and browser images, under the `controlled-0004` tag. The Shell build ran the TypeScript/Svelte checks. For the following commands set the applicable `FP_TEST_*_IMAGE` variables to those tags and use the previously qualified ingress and upgrade OCI fixtures described above.

| Command or flags | Current-build evidence |
|---|---|
| `bash contracts/conformance/run-sdk-https.sh` | Exit 0. Generated contract check and shared Rust, TypeScript and Python HTTPS transport, including no redirect following. |
| `FP_TEST_ADMIN_SHELL=1 FP_TEST_ENROLLMENT=1 FP_TEST_BOOTSTRAP_ENROLLMENT=1 bash components/shell/tests/run-browser.sh` | Exit 0. First canonical administrator and protected role, with shared QR enrollment, manual fallback and sign-in. |
| Same browser command with `FP_TEST_ACCOUNT_ADMIN=1` in place of the bootstrap flag | Exit 0. Ordinary enrollment and replay rejection, plus canonical account and audit regressions. Browser automated checks exercised keyboard, zoom, responsive widths, dark theme, forced colors and reduced motion. |
| `FP_TEST_CONNECTED=1 FP_TEST_LIVE_READINESS=1 FP_TEST_LIVE_NATIVE_INSTALL=1 FP_TEST_LIVE_NATIVE_WATCH=1 FP_TEST_LIVE_NATIVE_RELEASES=1 FP_TEST_K3S=0 bash components/deployment-controller/tests/live_automatic_compose.sh` | Exit 0. Signed browser installation with explicit consent, scope denial, bound controller reconciliation and readiness, workspace mount, upgrade, rollback, enable, withdrawal and exact cleanup. |
| `FP_TEST_CONNECTED=1 FP_TEST_LIVE_READINESS=1 FP_TEST_LIVE_INGRESS=1 FP_TEST_LIVE_NATIVE_UNINSTALL=1 FP_TEST_LIVE_UNINSTALL=1 FP_TEST_DATA_RETENTION=1 FP_TEST_LIVE_PURGE=1 FP_TEST_K3S=0 bash components/deployment-controller/tests/live_automatic_compose.sh` | Exit 0. Retained uninstall, separate purge permission and exact browser confirmation, independent owner refusal cases and verified receipt, fresh reinstallation scope and preserved unrelated data. |
| `bash components/shell/tests/run-k3s-packaging.sh` | Exit 0. Restricted Helm deployment served TLS assets, denied anonymous sessions and unlabeled network peers and exposed only ClusterIP. |

The lifecycle fixture projected credentials for each exact fence. Watchers performed the release transitions after browser requests. Retained purge used the independent data-owner fixture. These runs used disposable projects and did not mutate persistent owner-dev. An initial parallel run hit the host Docker address-pool limit. The retained purge test passed when retried after the Helm run released its network slot.
