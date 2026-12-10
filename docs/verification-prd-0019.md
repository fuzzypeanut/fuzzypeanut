# PRD 0019 verification — OIDC profile and binding administration

Scope follows the [approved decisions](../prds/Todo/0019-oidc-profile-and-binding-administration.md#approved-implementation-decisions-owner-2026-12-10). All local commands ran in Docker on an AMD64 development host on 2026-12-10 from the worktree root. The host's Docker address pools were exhausted, so the suites that need Compose networks (Identity and OIDC adapter conformance, the Chromium suite) run only in hosted CI.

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

Pending: `platform-identity` (conformance and the SQL test), `platform-oidc-wrapper` (real Dex migration cases), `unit (gateway)`, `sdk`, and `shell-browser`, whose provider mode adds `FP_TEST_PROVIDER_MIGRATION=1` with a second adapter and Dex client.

## Remaining gates

- ARM64 and Restricted K3s runs of the new browser cases.
- The installer does not create adapter inputs or build the adapter image; Helm and Compose packaging is operator-driven.
- Manual screen-reader review of the provider rows and the migration dialog.
