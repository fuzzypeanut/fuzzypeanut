# Developer guide

This guide is the starting point for working on FuzzyPeanut, or for building an application that runs on it. FuzzyPeanut is a development preview: contracts are versioned, but several are still at `1.0.0-dev` maturity, and production release is blocked.

## Repository organization

This repository owns the platform. Use the [application and provider repositories](traceability.md#application-and-provider-repositories) for their source, migrations, packaging and tests. Components never import one another's internal code or query one another's databases.

| Path | Contents |
| --- | --- |
| `components/identity`, `components/authorization`, `components/audit` | Accounts and sessions, permissions and groups, append-only audit. [fp-auth](https://github.com/fuzzypeanut/fp-auth) owns native credentials. |
| `components/gateway`, `components/shell` | Rust HTTPS Gateway plus the Svelte Application and Administrative Shells |
| `components/registry`, `components/deployment-controller` | Signed package catalog, approvals, execution fencing; the controller that runs workloads on Compose or Kubernetes |
| [Standalone suite components](../compat/suite.json): [Contacts](https://github.com/fuzzypeanut/contacts), [Calendar](https://github.com/fuzzypeanut/calendar), [Files](https://github.com/fuzzypeanut/files), [Mail](https://github.com/fuzzypeanut/mail), [Documents](https://github.com/fuzzypeanut/documents), [Spreadsheets](https://github.com/fuzzypeanut/spreadsheets), [Presentations](https://github.com/fuzzypeanut/presentations) | `compat/suite.json` selects the application revisions the installer uses. Each application owns its backend, migrations, frontend module, public contracts, packaging and tests in its own repository. |
| `components/design-system` | Shared Svelte components, tokens and workspace styles used by first-party apps |
| `components/sdk-rust`, `sdk-python`, `sdk-typescript` | Public SDKs |
| `components/deploy` | Compose files, Helm charts, the development deployment scripts and infrastructure tests |
| `components/oidc-wrapper` | External OpenID Connect provider wrapper |
| `contracts/` | Platform contracts: plugin manifest schema, Shell, Authorization, Registry handoff, settings, installation and AI |
| `docs/` | Architecture, ADRs, security, verification records and evidence |
| `prds/` | Product requirements and acceptance criteria for the platform and the applications still in this repository, and the index of all PRDs |

## Architecture in brief

- The browser talks to one HTTPS **Gateway** in front of the **Shell**. The Gateway authenticates the session and authorizes each application route against current permissions. It forwards requests only to the workload the Registry has approved and fenced for that organization.
- **Applications** are signed packages. Each runs as its own workload with its own database, migration role and runtime role, and its own workload key for calling Authorization and Audit.
- The **Registry** stores immutable signed candidates, organization approvals, install intents and execution fences. The **deployment controller** turns those into running containers or pods with exactly the approved inputs and network access.
- Applications cooperate through **optional capabilities**. A provider declares a versioned capability with an OpenAPI contract. A consumer declares that it optionally consumes it, and the Shell reports at runtime whether it is bound. Every app must keep working when its counterparts are absent. Backends can also call each other through the platform ([applications that work together](calls-between-applications.md), a draft).

Further reading: [architecture](architecture.md), [contracts](contracts.md), [security](security.md) and [decisions](decisions.md). Accepted decisions are recorded as ADRs, for example the [Rust core](rust-core-adr.md), the [developer ecosystem](developer-ecosystem-adr.md) and [networking](networking-adr.md).

## Application-owned data

- Each application owns its PostgreSQL database and migrations, under `components/<app>/migrations`. Nothing else reads or writes it.
- Large content belongs in an operator-approved provider. For example, Files keeps content in S3-compatible storage under an organization namespace.
- Cross-application features exchange **references**, never copies of another app's records. Bytes move only through the member's own authorized requests. Each provider re-checks the member's access on every call.
- Uninstalling keeps data by default. Purging is a separate, explicitly confirmed operation.
- Uninstalling also sets aside the access that people have to the plugin. The next installation asks once whether to restore it. Purging deletes it. To split or rename a permission, see [permission names and replacements](../contracts/plugin-manifest.md#permission-names-and-replacements).

## Public API and capability contracts

| Contract | Location |
| --- | --- |
| Plugin manifest 1.0.0 (schema and semantics) | [contracts/plugin-manifest.md](../contracts/plugin-manifest.md), [schema](../contracts/plugin-manifest.schema.json) |
| Shell mount and discovery API | [contracts/shell/v1.openapi.yaml](../contracts/shell/v1.openapi.yaml) |
| Authorization for workloads | [contracts/authorization/v1.openapi.json](../contracts/authorization/v1.openapi.json) |
| Registry–controller handoff | [contracts/registry](../contracts/registry) |
| Settings v1 | [contracts/settings/README.md](../contracts/settings/README.md), [OpenAPI](../contracts/settings/v1.openapi.json) |
| Application APIs | `components/<app>/<app>.openapi.json` (or `.yaml` for Calendar) |
| Contact suggestions capability | [fuzzypeanut/contacts contact-suggestions.openapi.json](https://github.com/fuzzypeanut/contacts/blob/623fd85f299ea53f02c4a1cb58037d40d98e9181/contact-suggestions.openapi.json) |
| Mail scheduling delivery capability | [Mail scheduling contract](https://github.com/fuzzypeanut/mail/blob/main/mail-scheduling.openapi.json) |

A consumer keeps a byte-identical copy of the capability contract inside its own component, and its tests check that the copy matches. Capability identifiers are application-specific (`<plugin id>.<capability>`): for a consumed capability, the Registry binds exactly one provider per identifier and organization.

## SDKs

| SDK | Use it for | Build and test |
| --- | --- | --- |
| [TypeScript](../components/sdk-typescript) | Browser modules. Provides same-origin platform requests, discovery, optional-capability state and module lifecycle. It never sees tokens. | `npm ci`, `npm pack` in the pinned Node container |
| [Rust](../components/sdk-rust) | Workloads. Provides typed resource references, scoped workload proofs over pinned TLS and capability decisions. | `cargo test --locked` in the pinned build container |
| [Python](../components/sdk-python) | Workloads in Python, with the same contract as the Rust SDK | `python -m unittest discover -s tests` in a container |

The three SDKs share conformance fixtures under [contracts/conformance](../contracts/conformance), so they behave identically.

## Building a native application

A FuzzyPeanut application has the following parts:

1. **Backend.** Any language that can serve HTTPS inside a container, hold its own database credentials, and call Authorization and Audit with its workload identity. First-party apps use Rust and build static binaries into minimal images.
2. **Frontend module.** An ES module that the Shell mounts into the workspace with a supplied context: organization, abort signal, theme and optional-capability subscription. First-party apps use Svelte 5 and TypeScript. Any framework works if the module honors the mount contract and cleans up when unmounted.
3. **Manifest.** Declares the plugin ID, routes, permissions, provided and consumed capabilities, required operator inputs (secrets and egress profiles), settings and frontend artifacts. `settings` is required: the Registry refuses a new package without it, so write `"settings": []` if your plugin has none. See [signed settings declarations](../contracts/plugin-manifest.md#signed-settings-declarations).
4. **Signed package.** The manifest, OCI image digest and frontend artifact, signed by the publisher's key. Each app has a `package.py` that builds the package from exact local build outputs. See [the Files packager](https://github.com/fuzzypeanut/files/blob/main/package.py) for a complete example.

A good model to copy is a recent app such as [Files](https://github.com/fuzzypeanut/files) or [Mail](https://github.com/fuzzypeanut/mail). Each has a README, PRD, OpenAPI contract, migrations, `package.py`, service and browser tests, and signed Compose and K3s qualification scripts.

Applications cannot grant themselves network access, secrets or permissions. An operator approves each of these per organization.

The workspace and administrative Gateways present different TLS client certificates issued by the same workload CA. A plugin that accepts requests from both must authenticate both clients. The certificate identifies the transport peer. For each request, verify the signed, route-scoped delegation and check the caller's permission for the requested action and organization. For [managed settings](../contracts/settings/README.md), use Authorization's settings check, which also requires the administrative Gateway signer. Never infer administrative access from a certificate or a caller-supplied header.

**Licensing your plugin.** FuzzyPeanut, its SDKs and its contracts are Apache-2.0, so you may license your own plugin however you choose, including under a proprietary or commercial license. Declare that license in the manifest's `license` field. The FuzzyPeanut name and logo are covered by [TRADEMARKS.md](../TRADEMARKS.md).

## Styling and components

- **Integrated today:** the [design system](../components/design-system) used by the Shell and first-party apps. It provides CSS tokens for light, dark and system themes and three densities, plus accessible Svelte components (Button, Dialog, Menu, Tabs, SplitPane, Status, Toolbar, Table, Navigation, PageHeader and others). The authenticated Shell includes a component catalog under Account → Developer tools.
- **Under development, not on `main`:** a framework-independent public styling SDK and portable themes, so third-party apps built with any framework can match the workspace. Until it lands, non-Svelte apps should use the semantic CSS tokens from `tokens.css`.

## Docker-based development

All builds and tests run in containers. You need Docker, `bash` and `git` on the host, and nothing else.

```bash
# From the platform root, qualify the Files repository pinned in compat/suite.json
bash tools/distribution/qualify-ci.sh frontend files
bash tools/distribution/qualify-ci.sh service files
RUNNER_TEMP="$(mktemp -d)" bash tools/distribution/qualify-ci.sh files-browser
```

When a pull request moves an application's pin in `compat/suite.json` to a commit with accessibility fixes, remove the fixed entries from `tools/installer/tests/accessibility-known.json` in the same pull request. The accessibility phase of the installer test fails on an entry that no longer occurs and on every finding that is not listed.

Other entry points include:

- [Mail service tests](https://github.com/fuzzypeanut/mail/blob/main/tests/run.sh)
- `tests/run.sh` in [fuzzypeanut/contacts](https://github.com/fuzzypeanut/contacts)
- `bash tools/distribution/qualify-ci.sh service calendar`
- `bash tools/distribution/qualify-ci.sh service documents` invokes the tests from the selected Documents revision.
- `components/gateway/tests/run-tls.sh`
- `components/shell/tests/run-browser.sh`

Each component's README and VERIFICATION document list its exact commands.

## Isolated test environments

- Test suites create their own uniquely named Compose projects, networks and volumes, and remove only what they created. Never run global Docker cleanup, and never touch containers or volumes you did not create.
- Use fixture certificates and generated credentials only for tests. Never reuse them in a deployment.
- [Mail](https://github.com/fuzzypeanut/mail/tree/main/tests/signed) and [Files](https://github.com/fuzzypeanut/files/tree/main/tests/signed) maintain their signed qualification harnesses in their own repositories. They use isolated Compose projects or disposable K3s clusters with Restricted Pod Security.
- Limit build parallelism on shared machines (for example `CARGO_BUILD_JOBS=2`).

For a shared change, run the affected services against the same platform revision and identify the tested commits in the pull request. Give each run its own ports, secrets, package staging, volumes and Compose project or Kubernetes namespace. Keep test images and workloads separate from persistent owner-dev.

## Plugin development

[`fp`](../components/cli/README.md) creates a plugin from a published template and checks its manifest and contract files with the Registry's rules, offline.

## Git worktree development

Do every task in its own worktree on its own branch, so parallel work never collides. Leave the primary checkout on `main`, because several people or agents may share it. FuzzyPeanut spans several repositories (this platform, each application, `fp-auth` and the plugin templates). A convenient layout clones each as a sibling directory named after the repository, with worktrees in a shared `worktrees/` directory beside them:

```bash
git fetch origin
git worktree add -b prd/my-feature ../worktrees/fuzzypeanut-my-feature origin/main
# ... work, commit, push, open a pull request ...
git worktree remove ../worktrees/fuzzypeanut-my-feature   # after the branch is merged
```

To continue an existing branch, add a worktree for it (`git worktree add ../worktrees/fuzzypeanut-topic topic`) and compare its log with `origin` before editing.

- Keep commits component-local. Put a change to a shared contract, the Shell or a common engine in its own small, reviewable commit.
- Never commit secrets, generated credentials, database dumps or private deployment state. `.gitignore` covers the standard locations, but always check `git status` before committing.
- Rebase or merge from `main` through the normal Git workflow. Do not rewrite shared history.

## Testing and contribution requirements

- Write measurable acceptance criteria in the PRD before implementing, and keep a traceability table from criteria to tests.
- Every change needs tests that actually exercise it: unit tests, service tests against real PostgreSQL, and browser tests for UI. Fixtures and mocks must be clearly identified as such and must never stand in for production behavior.
- Report exact commands and results. Never claim a check passed if it was not run.
- Keep KISS: no speculative infrastructure, and no new dependency without a reason.

See [CONTRIBUTING.md](../CONTRIBUTING.md) for the pull request process.
