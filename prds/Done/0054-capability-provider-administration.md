# Follow-up PRD — Capability provider administration

Owner-approved transfer from [PRD 0004](0004-shell-design-sdks.md#controlled-development-integration).

## Dependencies

ADR 009 capability interfaces and defaults, and PRD 0004 optional contribution lifecycle. Shared AI interaction moved to AI-08 of [PRD 0060](../Todo/0060-ai-roadmap.md).

## Acceptance and traceability

- Expose provider-independent SDK contracts, capability status and native provider administration for configuration, testing, policy, limitations, audit and approved replacement. Demonstrate a conforming provider switch without rebuilding a consuming plugin. Publish provider author contracts and conformance instructions.
- Reserve provider-neutral AI SDK hooks and the optional Work with AI contribution. Verify reactive availability and absence/disable cleanup. Shared prompt/stream/preview/confirmation and AI preferences moved to AI-08 of [PRD 0060](../Todo/0060-ai-roadmap.md), which implements them with verified APIs.
- Preserve capability authorization, fail-closed contradictory status and ordinary application operation while providers are absent or unavailable.

## Requirement status

| ID | Requirement | Status | Evidence |
| --- | --- | --- | --- |
| P-1 | Provider-independent SDK contracts and capability status | Done | `capabilityAvailability` and `capabilityPath` in all three SDKs with shared vectors (`sdk` job) |
| P-2 | Configuration | Done for providers with server or organization settings | An administrator reads and changes them in Server settings and Organization settings, through [settings v1](../../contracts/settings/README.md). The administrative page points there. The workspace shows neither the provider nor its settings. Settings v1 replaced application configuration v1 on 2026-12-28 (PRD 0066 S-3); until then the workspace listed a provider's settings route. Secrets stay in `secretRefs` |
| P-3 | Testing | Done | Live connection test by the administrative Gateway: route, mutual TLS and a readiness proof that Identity verifies. A release without a route is recorded as a failed test |
| P-4 | Policy | Done | `platform.providers.manage`, and the [selection conditions](../../contracts/plugin-manifest.md#implementing-another-packages-capability) enforced by the Registry. One transaction holds the organization's catalog lock while it reads the consumers, compares version ranges, enforces serving, test, scope, stored data, required consumers and revision, and stores the change. `provider_admin.py` approves an incompatible consumer release while a selection waits: the selection is refused |
| P-5 | Limitations | Done | Signed limits in the source review, the admitted release review and the provider page |
| P-6 | Audit | Done | Provider history and `fp.registry.provider.*` Audit events, in the transaction of the change. The event of a test or selection names the capability and the plugin |
| P-7 | Approved replacement | Done for configuration-only providers | Select and reset with revision, idempotency and confirmation. A selection names the tested release: an upgrade or rollback of the provider binds nothing until that release is tested and selected, and the upgrade dialogs say so beforehand. A suite update that would leave a requiring application without its selected provider is refused before anything is retired. Device protocols follow the selection. A stateful replacement is refused |
| P-8 | A conforming provider switch without rebuilding a consuming plugin | Done | `components/shell/tests/provider-switch.mjs`: two workloads, one unchanged consumer candidate and activation |
| P-9 | Provider author contracts and conformance instructions | Done | [Provider author checks](../../contracts/plugin-manifest.md#provider-author-checks) |
| P-10 | Reserve AI SDK hooks and the optional Work with AI contribution, with availability and cleanup | Done | [Work with AI reservation](#work-with-ai-reservation) |
| P-11 | Shared prompt, stream, preview, confirmation and AI preferences | **Moved, not done** | By agreement of the owner, 2026-12-28. Now part of AI-08 in [PRD 0060](../Todo/0060-ai-roadmap.md), which names each of these parts. Nothing of it is implemented here and nothing stands in for it |
| P-12 | Capability authorization, fail-closed contradictory status, ordinary operation without a provider | Done | Two bound offers are refused as ambiguous. A stopped or withdrawn selected provider makes only the capability unavailable |

P-11 was moved, not completed. The owner agreed to the move on 2026-12-28. No other requirement is open.

### Closing review, 2026-12-28

Every remaining requirement was compared with its evidence again.

- P-1, P-10: the `sdk` job reads the shared vectors for capability status in all three SDKs, contradictory reports included, and checks that the Work with AI contribution appears and is withdrawn (`components/sdk-typescript/tests/wire.mjs`).
- P-2: `provider-switch.mjs` (`shell-browser` job) reads the native settings route in the workspace and finds the pointer to it on the page.
- P-3: `provider-switch.mjs` for a passed test and for a stopped provider. The Gateway unit test `a_test_without_a_route_is_a_failed_test` in `capability.rs` for a release without a route.
- P-4, P-6: `provider_admin.py` (`sources` job) for the conditions, the lock, history and Audit events. `provider-switch.mjs` for the refusal without the permission and the records in the Audit ledger.
- P-5: `source_install.py` (`sources` job) compares the source review with the signed declaration and the admitted release reviews with it. `source-install.mjs` (`shell-browser` job) reads the limits in both dialogs. `provider-switch.mjs` reads the unsupported feature on the provider page and in its dialog.
- P-7: `provider_admin.py` and `provider-switch.mjs` for selection, reset and release changes. `tools/installer/tests/disabled-update.sh` (`installer.yml`) for the check before a suite update retires anything.
- P-8: `provider-switch.mjs`.
- P-9: the author checks name each command. The `sources` job now runs the platform reference test, the catalog mode of `run-tls.sh`. It passed locally on 2026-12-28 with migration 0044.
- P-12: the Registry unit test `one_offer_of_the_major_version_is_bound` in `provider_admin.rs` refuses two matching offers. `provider-switch.mjs` stops the selected provider: the capability answers 503, and the consumer's own route still answers.

Limits that stay: a provider without a native settings route is configured by its operator, and a stateful provider cannot be replaced. The [provisional decisions](#provisional-decisions) are still without an owner answer.

### Verification, 2026-12-27, AMD64

| Command | Result |
| --- | --- |
| `cargo test` for Registry and Gateway in their pinned build images | 65 and 51 passed, with the PRD 0066 settings stack merged |
| `qualify-ci.sh sdk` | Passed in all three SDKs, with contract validation |
| `components/registry/tests/run-sources.sh` | Passed, including `provider_admin.py`: claims, test, revision, replay, stored data, scope, incompatible and required consumers, refused resets, history and Audit |
| `FP_TEST_CATALOG_ONLY=1 components/gateway/tests/run-tls.sh` | Passed |
| `run-browser.sh` with `FP_TEST_ADMIN_SHELL=1 FP_TEST_PROVIDER_SWITCH=1` | Passed: test, switch, native settings route, stopped provider, reset, Audit and refusal without the permission |
| `run-browser.sh` modes optional bindings, contextual actions, source trust, source install, plugin disablement and uninstall, server settings | Passed |
| `tools/installer/test-settings-policy.sh` | Passed for Compose and Helm grants |

### Verification, 2026-12-28, AMD64

Run after the Registry checks a change under its catalog lock, a selection names its release, and a test without a route fails.

| Command | Result |
| --- | --- |
| `qualify-ci.sh unit gateway` and `unit registry` | 52 and 65 passed. The new Gateway test fails when the failure code is left out |
| `components/registry/tests/run-sources.sh` | Passed, with two new cases in `provider_admin.py`: a consumer release approved while a selection waits, and upgrades and rollbacks of the selected provider that change scope, migration or version |
| `generate_sdk.py` | 11 generated files unchanged |

After the follow-up to the review (migration 0044):

| Command | Result |
| --- | --- |
| `components/registry/tests/run-sources.sh` | Passed, with new cases in `provider_admin.py`: the upgrade notice, the group check with releases and version ranges, device lookup, Audit targets, and rollback, uninstall and purge after a stateful upgrade |
| `tools/installer/tests/disabled-update.sh` | Passed: the installer checks all packages together before it retires anything, and prints the reason of each refusal |
| `run-browser.sh` with `FP_TEST_ADMIN_SHELL=1 FP_TEST_PROVIDER_SWITCH=1` | Passed, with the notice in both upgrade dialogs and the notice about connected devices |
| `FP_TEST_CATALOG_ONLY=1 components/gateway/tests/run-tls.sh` | Passed |
| `generate_sdk.py` and the Shell's web build stage | Passed |

The providers in these tests are synthetic workloads. No real alternative provider has been qualified.

### Provisional decisions

Taken without an owner answer. Each is the restrictive choice.

1. A package states `implements` in its signed declaration, and an administrator's selection makes it bind. A claim alone binds nothing. This resolves the trusted binding policy that the replacement evidence below called for.
2. The selection is per organization. Installation-wide, namespace and integration selection are not offered.
3. A selected provider that stops serving, or runs another release than the selected one, leaves the capability unavailable. There is no fallback. [PRD 0103](../Todo/0103-ai-capability.md) changes this for an application that offers an interface of the platform: its selection follows its updates.
4. A provider that does not declare its migration type is treated as stateful and is refused.
5. A connection test counts for one hour and only for the tested release. It proves reachability and identity, not behavior.
6. While an approved plugin requires the capability, neither the provider nor its selected release can change. The operator disables that plugin first. An upgrade of a selected provider therefore interrupts a plugin that requires it until it is enabled again.
7. A reset meets the same stored-data and version conditions, for the owner's approved release. The way out of a refusal is to disable that plugin, reset, and enable it again after review.
8. Members need permission for the new provider's route. A selection grants no access.
9. After an upgrade of a selected provider to a stateful release, the provider can change only after a rollback to the selected release or a completed purge. An uninstall is not enough, because it keeps the data.
10. Only the first administrator of a new installation receives `platform.providers.manage`. Existing installations need an operator grant.

[Original acceptance](0004-shell-design-sdks.md) · [Verification record](../../docs/verification-prd-0004.md)

## Admitted release review

| Requirement | Acceptance | Verification |
| --- | --- | --- |
| Provider limitations | Each eligible release carries the signed provider declaration with its own offered version, including scope, unsupported features and migration contracts. A non-provider has an empty list. | Registry source installation fixture compares admitted packages with signed source reviews |
| Administration and replacement | Install, upgrade, rollback and re-enable dialogs use the same provider review as the Available page. Review does not select a provider or change any approval. | Shared Shell component, generated SDK, browser fixture |

### SDK capability availability

| Requirement | Acceptance | Verification |
| --- | --- | --- |
| Provider-independent capability status | Report the exact platform status for a capability. Missing and contradictory decisions yield no usable status regardless of order. Only available enables optional contributions. | Rust, Python and TypeScript wire tests read shared vectors for all five statuses, repeated decisions, missing decisions and conflicting decisions. |

### Replacement evidence

The [provider author checks](../../contracts/plugin-manifest.md#provider-author-checks) document package validation, activation and conformance. The PostgreSQL catalog fixture changes the signed release and OCI workload under a single provider namespace. Approval alone leaves discovery empty. After a simulated activation, the new candidate appears with the original consumer candidate and activation request. Withdrawal removes the binding. An incompatible successor stays unavailable. The SDK job passed the shared availability cases and Chromium confirmed matching signed provider reviews before and after admission.

This fixture exercises Registry decisions. Each real provider implementation still needs its own behavioral qualification. Replacement between packages follows the [requirement status](#requirement-status). Stateful migration tools belong to the capability that owns the data.

### Work with AI reservation

| Requirement | Acceptance | Verification |
| --- | --- | --- |
| Optional Work with AI | Offer a host registration hook for the preliminary AI capability IDs. Only exact verified versions enable the contribution. Withdraw on disable, workspace teardown and explicit disposal. No prompt or requests before AI-08. | SDK tests exercise missing support, unsupported versions, repeated callbacks, withdrawal and resubscription. |
