# PRD 0019 verification — OIDC profile and binding administration

Scope follows the [approved decisions](../prds/Done/0019-oidc-profile-and-binding-administration.md#approved-implementation-decisions-owner-2026-12-10). All local commands ran in Docker on an AMD64 development host on 2026-12-10 from the worktree root. The host's Docker address pools were exhausted, so the suites that need Compose networks (Identity and OIDC adapter conformance, the Chromium suite) run only in hosted CI.

## Traceability

| Criterion | Implementation | Verification |
|---|---|---|
| AC1 list without secrets, stable profile ID | Adapter `Provider::profile_id` (`components/oidc-wrapper/src/provider.rs`); Identity list read (`accounts.rs`); Gateway fan-out (`browser.rs`); `listConfiguredProviderProfiles` | Adapter unit test `profile_id_is_stable_and_sensitive_to_every_field`; Chromium list assertions (ids, profile ID shape and repeatability, no `/fixture`, address, CA, client ID or secret) |
| AC2 provider-scoped routes, 404 and 400 | Gateway `provider_route`, `chosen_provider`, empty-body rule | Gateway unit tests `administrative_provider_routes_name_a_configured_provider`, `browser_selects_only_configured_providers_by_id`; Chromium 400 (five body kinds) and 404 cases |
| AC3 profile-bound activation, replay | Identity migration 0021 `administer_oidc_provider` | `components/identity/tests/provider-migration.sql` (stage, exact and conflicting replay, untested and changed-profile activation, restage, retest, activation); Chromium stage, test, 409 and replay |
| AC4 attributed journal and receipt | Migration 0021 receipt columns | SQL test "journal and receipt attribute actor, provider, profile and references" |
| AC5 catalog rejections | Unchanged `ProfileCatalog` and `from_approved` checks | Adapter unit tests `catalog_rejects_unapproved_references_and_inline_secrets`, `plain_http_and_credentialed_issuers_are_rejected`; Chromium fixture `validate-config` rejections |
| AC6 migration preserves actor and history | `migrate_federated_identity`; adapter migrate flow; Gateway `/api/v1/auth/oidc/migrate`; Shell "Move sign-in to another provider" | SQL test; adapter conformance with real Dex (bindings, revoked session, journal superset, new sign-in as the same actor); Chromium migration and fixture journal check |
| AC7 claimed destination | `create_identity_binding` conflict returns `conflict` before any retirement | SQL test; adapter conformance (409, bindings, journal and session unchanged); Chromium refusal on the administrator's session |
| AC8 denials | Session, proof, deadline and provider checks in `migrate_federated_identity`; adapter session binding and one-time flow | SQL test (no live session, replay, expired, wrong issuer); adapter conformance (wrong session binding 403, callback replay 401, replayed proof 403) |
| AC9 only enabled providers and supported actions | Gateway `providers` in `/api/v1/auth/methods` from Identity's enabled list; Shell per-provider buttons, per-state actions | Chromium methods assertion and sign-in buttons; tampered callback routing fails |
| AC10 no upstream data in SDK or plugin contexts | Methods and session carry provider IDs and the canonical actor only | Chromium: plugin mount context keys and `user` equal `{actorId}`; bootstrap JSON after Dex sign-in has no token, issuer or subject |

## Local results

| Check | Command | Result |
|---|---|---|
| OIDC adapter | `cargo clippy --locked --all-targets -- -D warnings` and `cargo test --locked` in `components/oidc-wrapper` (`rust@sha256:c0a38f…`) | no warnings; 3 passed |
| Identity | same, in `components/identity` | no warnings; 1 passed |
| Gateway | same, in `components/gateway` | no warnings; 6 passed |
| Identity migrations and SQL test | all migrations applied by the migration role to PostgreSQL 18.7 (`postgres@sha256:64c8b0…`, `--network none`), then `psql -f components/identity/tests/provider-migration.sql` | 29 PASS, rolled back |
| Generated SDKs | `python -B contracts/conformance/generate_sdk.py --check` (pinned PyYAML) | PASS, shell=67 |
| TypeScript SDK | `npm ci && npm run build && node --test tests/wire.mjs` | 12 passed |
| Shell | `npm ci && npm run check && npm run build` | 0 errors, 1 pre-existing warning (`AuthenticatorSetup.svelte` canvas role) |
| Suite chart | `helm lint --strict` (default values and two `oidcProviders`), `helm template --show-only templates/oidc.yaml` in a pinned Helm container | 0 failed; rendered Deployment, Service and egress policy per adapter |
| Compose fragment | `docker compose -f components/deploy/oidc.compose.yaml config -q` with sample inputs | valid |
| Test sources | `node --check browser.mjs`, `python -m py_compile` on the adapter conformance and browser fixture, `bash -n run-browser.sh` | pass |

## Hosted CI

These jobs passed on pull request #67 ([run 48633498156](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48633498156)) and again on `main`.

### Release-gate run on main (7ee047e)

On 2026-12-11 the owner authorized this run. [Native qualification 48699052928](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48699052928) was dispatched on `main` at `7ee047e726e1bfa575b3ac7ce3f95b27430113c1`, on AMD64 GitHub-hosted runners. A manual dispatch selects every component suite.

| Job | Result | Relevant observations |
|---|---|---|
| `platform-identity` ([job](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48699052928/job/149707584437)) | Passed | Identity conformance and the provider-migration SQL test (AC3, AC4, AC6–AC8) |
| `platform-oidc-wrapper` ([job](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48699052928/job/149707584747)) | Passed | Real Dex: "browser binding migration with proof of ownership, old session withdrawal, preserved actor and journal, and new sign-in"; "claimed migration destination and replayed migration proof change nothing" (AC6–AC8) |
| `unit (gateway)` ([job](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48699052928/job/149693687067)) | Passed | Provider route and selection tests (AC2) |
| `sdk` ([job](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48699052928/job/149707584436)) | Passed | Generated SDK check |
| `shell-browser` ([job](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48699052928/job/149707584463)) | Passed | Provider mode `FP_TEST_PROVIDER_POLICY FP_TEST_PROVIDER_LINK FP_TEST_PROVIDER_ACTIVATION FP_TEST_OIDC_PROFILE_CATALOG`: pinned profile staged, tested and activated with replay protection; catalog rejections; attributed receipts (AC1–AC5, AC9, AC10) |

**Browser migration gap.** The Chromium migration cases (AC6–AC8 in the browser) are gated by `FP_TEST_PROVIDER_MIGRATION=1` in `components/shell/tests/browser.mjs` and `serve_browser.py`. The `browser` mode list in `tools/distribution/qualify-ci.sh` does not set that variable, so those cases did not run in this run or on pull request #67. The earlier "Pending" note here assumed they would. AC6–AC8 are covered by the SQL test and the real-Dex adapter conformance above, but not in Chromium. Enabling the mode is a CI change outside this verification record.

### Browser migration run (76abd67)

Pull request #77 adds a browser mode with `FP_TEST_PROVIDER_MIGRATION=1` to `tools/distribution/qualify-ci.sh`. The `shell-browser` job passed on AMD64 on the PR head `76abd677bbacbc1a31452e615d384d274f18c8b2` ([run 48813928354, job](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48813928354/job/150097350495)). This was the first CI run of these Chromium cases:

- "browser binding migration with proof of ownership, claimed destination refusal, tampered adapter routing denial, old session withdrawal and preserved actor and memberships" (AC6, AC7, AC9);
- "browser migration preserved the account's journal history and retired its previous binding" (AC6).

This closes the browser migration gap above on AMD64.

### Restricted K3s browser runs (2026-12-27)

`components/shell/tests/run-browser.sh` with `FP_TEST_ADMIN_K3S=1` runs the Gateway and every OIDC adapter as Pods on a disposable K3s node, in a namespace that enforces Restricted Pod Security. Each adapter has its own Secret and a NetworkPolicy that admits only the Gateway and lets it reach only Identity, PostgreSQL, Dex and DNS. The fixture starts no adapter process in this mode. Identity, Authorization, Registry, Audit, PostgreSQL and Dex stay in the fixture outside the cluster, so this is not a run of the installer's chart; the `helm-oidc` job covers that with Keycloak (PRD 0041).

Both runs used the images of `751f7107d0fb` on AMD64 with these variables set to 1: `FP_TEST_ADMIN_K3S FP_TEST_ADMIN_SHELL FP_TEST_PROVIDER_POLICY FP_TEST_PROVIDER_LINK FP_TEST_PROVIDER_ACTIVATION FP_TEST_OIDC_PROFILE_CATALOG`.

| Run | Result |
|---|---|
| Profile and activation | Passed: 1 adapter Pod; staging, real test, activation with replay protection, sign-in limits, linking, unlinking, catalog refusals and attributed receipts |
| The same with `FP_TEST_PROVIDER_MIGRATION=1` | Passed: 2 adapter Pods; the cases above and binding migration with proof of ownership, claimed destination refusal, tampered adapter routing denial, old session withdrawal, and preserved actor, memberships and journal history |

The `browser` mode of `tools/distribution/qualify-ci.sh` now includes both runs.

## Remaining gates

- ARM64 runs of the browser cases, deferred until 1.0 ([#246](https://github.com/fuzzypeanut/fuzzypeanut/issues/246)).
- Manual screen-reader review of the provider rows and the migration dialog ([owner checklist](owner-checklist.md)).
