# SDK compatibility, migration and release

FuzzyPeanut ships three independently versioned SDKs. All three generate their models and operations from the public contracts with `contracts/conformance/generate_sdk.py`.

| SDK | Package | Role |
|---|---|---|
| Rust | `fuzzypeanut-sdk` (`components/sdk-rust`) | Workload client. The caller supplies a scoped proof for each call. |
| Python | `fuzzypeanut-sdk` (`components/sdk-python`) | Workload client with the same surface as Rust. |
| TypeScript | `@fuzzypeanut/sdk` (`components/sdk-typescript`) | Same-origin browser and session client for the Shell and application modules. |

The workload SDKs do not cover Shell session or administration operations. The browser SDK carries no workload proofs.

## Compatibility matrix

Every contract below is at version 1.0.0. The coverage column shows generated operations against the operations the contract declares. `generate_sdk.py --check` enforces every count.

| SDK version | Foundation v1 | Authorization v1 | Office resources | Recipient discovery v1 | Shell v1 | Appearance v1 |
|---|---|---|---|---|---|---|
| Rust 0.1.0 | Models | 1 of 2 | None | None | Not in scope | Not in scope |
| Rust 0.1.1 | Models | 2 of 2 | 11 of 11 | Models | Not in scope | Not in scope |
| Rust 0.1.2 | Models | 3 of 3 | 11 of 11 | Models | Not in scope | Not in scope |
| Python 0.1.0 | Models | 1 of 2 | None | None | Not in scope | Not in scope |
| Python 0.1.1 | Models | 2 of 2 | 11 of 11 | Models | Not in scope | Not in scope |
| Python 0.1.2 | Models | 3 of 3 | 11 of 11 | Models | Not in scope | Not in scope |
| TypeScript 0.1.0 | Models | `checkAuthorization` | Not in scope | Not in scope | Hand-written subset | None |
| TypeScript 0.1.1 | Models | `checkAuthorization` | Not in scope | Not in scope | 67 of 67 | 5 of 5 |

Plugin manifests declare SDK ranges such as `>=0.1.0 <0.2.0`. These ranges admit every 0.1.x version. The Registry compares each range with the package versions it embeds at build time (`components/registry/sdk-releases.py`). An application that asks which members may use it needs `>=0.1.2 <0.2.0` for Rust, so that a platform without that call refuses it.

Shared behaviour across all three SDKs, tested against `contracts/shell/sdk-fixtures.json`:

- **Errors.** A non-success response produces `status`, `code` and `requestId` from the published error envelope. A `code` or `requestId` that is absent, malformed or not a string reads as absent.
- **Mutation outcome.** If a mutation (POST, PUT, PATCH or DELETE) fails in transport before its response arrives, the error has status 0 and code `OPERATION_OUTCOME_UNKNOWN`. The same code applies when the mutation's success body cannot be read, or when it returns a 5xx without a code. A server-supplied code, such as `OPERATION_NOT_DISPATCHED`, is kept unchanged.
- **Cursors.** The SDK passes each opaque `nextCursor` back unchanged. Iteration ends when `nextCursor` is absent or null. An empty or non-string cursor is an error. A page limit must be an integer from 1 to 100. Omitting it lets the provider apply its default.
- **Idempotency.** An operation whose contract requires `Idempotency-Key` cannot be called without a non-empty key. The key is sent unchanged. A 409 replay conflict surfaces as a typed API error.
- **Capability routes.** A capability route prefix from discovery must be a canonical `/api/v1/` path with no query string and no trailing slash. The SDK joins it only to the configured origin.

## Pre-1.0 migration notes

The 0.1.1 releases add to 0.1.0. They change no function signatures, except as listed here.

### Rust 0.1.0 to 0.1.1

- `Error` has two new variants: `Argument(&'static str)` for client-side contract violations, such as an empty Idempotency-Key or a limit outside 1 to 100, and `InvalidResponse` for a success body that does not match the contract. Exhaustive `match` expressions on `Error` need a wildcard arm. Every first-party consumer already has one.
- A success body that does not decode used to return `Error::Transport`. It now returns `Error::InvalidResponse`. For a mutation, the error is `Error::Api { code: Some("OPERATION_OUTCOME_UNKNOWN"), .. }`.
- A mutation transport failure used to return `Error::Transport`. It now returns `Error::Api { status: 0, code: Some("OPERATION_OUTCOME_UNKNOWN"), request_id: None }`. A mutation 5xx without a code now carries the same code.
- The `authorization` module is now public. It adds `check_current_group_membership`, `GroupMembershipCheck`, `GroupMembershipDecision` and `OPERATIONS`.
- New modules: `office_resources` (with `OfficeResources::new(&client, prefix)`) and `recipient_discovery`. New helpers: `collect_pages`, `next_cursor`, `page_limit`, `check_idempotency_key`, `is_route_prefix` and `api_error`.

### Rust 0.1.1 to 0.1.2

- New: `authorization::check_application_access` and its models, and the helper `ApplicationAccess` for work that no member's request starts ([PRD 0098](../prds/Todo/0098-background-access.md)). It signs the question with the workload's key, shares answers for at most 4 seconds and pauses between failed questions. `lost` ends long work when the last "yes" expires, even while a question is open. An ID that is not a UUID is `Unknown` in the helper; the generated call gets 400 for the whole question. Nothing else changes.

### Python 0.1.1 to 0.1.2

- New: `Client.check_application_access` and its models. The caller signs the proof. One invalid member ID makes the platform refuse the whole question with 400.

### Python 0.1.0 to 0.1.1

- A mutation transport failure used to raise `URLError` or `OSError` from `Client.request`. It now raises `ApiError(0, "OPERATION_OUTCOME_UNKNOWN", None)`. A mutation whose success body is not JSON, or a 5xx without a code, raises `ApiError` with the same code.
- `ApiError.code` and `ApiError.request_id` are `None` unless the envelope supplies strings.
- `Client.request` accepts `data=` for an octet-stream body.
- Every generated dataclass now has `to_wire()` and `from_wire()`. `EventEnvelope.to_wire()` output is unchanged.
- New: `Client.check_current_group_membership`, the `office_resources` module (with `OfficeResources(client, prefix)`), the `recipient_discovery` module, `pages`, `page_limit` and `api_error`.

### TypeScript 0.1.0 to 0.1.1

- The transport moved from `index.ts` to `transport.ts`. `index.ts` re-exports `ApiError`, `isCanonicalApiPath` and `request`, so existing imports are unchanged.
- The generated operations are exported as the namespaces `shell`, `appearance` and `pluginSettings`. Each namespace has an `OPERATIONS` list. Browser-loaded URLs are builders: `shell.completeFederationUrl` and `shell.getApprovedModuleUrl`.
- `localSession`, `discovery`, `administration`, `auditAccess` and `readAudit` remain as facades over the generated operations, and their wire requests are unchanged. Some facade return types now come from the contract:
  - `administration.installPlugin` accepts `architecture` only as `'amd64' | 'arm64'`.
  - `administration.confirmRetainedPurge` resolves to `shell.ChangeRetainedPurgeResponse`.
  - `localSession.logout` resolves to `{status: 'signed_out'}`, now documented in Shell v1.
- Every generated operation that requires `Idempotency-Key` throws `TypeError` before sending if the key is missing or empty.
- `ApiError.retryAfter` holds the seconds of a `Retry-After` header. A date in that header is not read.
- New helpers: `pages`, `pageLimit` and the type `OperationOptions`, which supplies `signal` and extra headers, such as `X-FP-Organization` for plugin routes.

### Contract changes in this release

- Shell v1 (PRD 0095, unreleased): a package that `readPluginReenableCatalog` returns can have `newInputs`, the network access and secrets that a release brought by an update declares for the first time. `requestPluginReenable` then needs exactly these in `approvedInputs`, each as `KIND:NAME`; otherwise it answers 409 `INPUTS_UNAPPROVED`. `administration.installPlugin` takes `approvedInputs`.
- Application configuration v1 is removed before 1.0 (PRD 0066 S-3). [Settings v1](../contracts/settings/README.md) replaces it, also for infrastructure providers. `pluginConfiguration`, `pluginConfigurationContract`, their types and `ApplicationSummary.configurationPath` are gone from the TypeScript SDK. Use `pluginSettings` with the path from the settings declaration.
- Appearance v1: the five operations gained the operationIds `readAccountAppearance`, `writeAccountAppearance`, `readOrganizationAppearance`, `readAdministrativeOrganizationAppearance` and `updateAdministrativeOrganizationAppearance`. The wire is unchanged.
- Shell v1: the 200 response of `localLogout` now documents the `{"status": "signed_out"}` body that the Gateway and fp_auth already return.
- Shell v1 (PRD 0019, unreleased): provider administration is a collection. `listConfiguredProviderProfiles` replaces `readConfiguredProviderProfile`, and staging, activation, the sign-in test and the discovery test take a `providerId` path parameter under `/api/v1/admin/authentication-providers`. `beginFederation`, `beginFederatedAccountLink` and `beginFederatedAccountUnlink` take a required `{providerId}` body, and `beginFederatedAccountMigration` is new. The facades follow: `administration.configuredProviders` returns the list, `changeConfiguredProvider`, `beginProviderSignInTest` and `testProviderDiscovery` take a provider ID, the `localSession` begin functions take one, and `localSession.beginBindingMigration` is new.

## Generated-client check

```
python -B contracts/conformance/generate_sdk.py --check
```

The check needs PyYAML from `contracts/conformance/generator-requirements.lock`. PyYAML is a generator-only tool and is MIT licensed; no SDK artifact contains it. The check fails if any generated file differs from the contracts, or if any in-scope operationId is missing from an SDK's `OPERATIONS` list or has no generated function. `contracts/conformance/run-sdk-https.sh` runs the check before the HTTPS conformance suite. CI runs both in the `sdk` job (`tools/distribution/qualify-ci.sh sdk`).

## Release process

1. Change the contract first, then run `generate_sdk.py` without `--check` and commit the generated files together with the contract change.
2. Bump only the SDKs whose package contents changed: `Cargo.toml`, `pyproject.toml`, or `package.json` with `package-lock.json`. A Rust version bump also updates each consumer's `Cargo.lock` entry for `fuzzypeanut-sdk`. Use a patch version for additive changes. Before 1.0, a breaking change takes the next minor version. That bump must update every manifest `sdks` range and the Registry conformance vectors in the same change, and add a migration note here.
3. CI must pass the `sdk` job:
   - generator check;
   - HTTPS conformance for the three SDKs;
   - wire fixtures in the three SDKs;
   - `npm pack`, `cargo package --locked` and `pip wheel --no-deps`, each verified to contain the Apache-2.0 `LICENSE`.
   It must also pass the Shell browser job and the service jobs of the Rust consumers.
4. Publication to npm, crates.io and PyPI is an owner-authorized release step. It shares the package hosting and namespace decision D-3 in [PRD 0052](../prds/Todo/0052-component-repositories.md). Until that authorization exists, packages are built and verified only locally and in CI.
5. Update this matrix and the migration notes.

## Support window

Not applicable yet: no stable (1.0) release exists. After the first stable release, `docs/contracts.md` requires the previous major to stay supported and verified for six months after its replacement ships.
