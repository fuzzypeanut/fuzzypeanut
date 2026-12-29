# PRD — fp, the plugin developer command line

Status: **Slice 1 (C-1 to C-10) is implemented in [`components/cli`](../../components/cli/README.md). C-11 to C-15 are open.** Split out of [PRD 0053](0053-ecosystem-follow-ons.md), scope DX-01. The [owner decisions](#owner-decisions) carry recommended answers, and work that publishes nothing may start on those answers. This PRD does not block 1.0.

## Problem

A plugin author has the three published templates and their scripts. Two things are missing.

- **The Registry's own answer, before a release.** The templates check a manifest with `tests/fixtures/validate-manifest.py`, which is a second, smaller copy of the rules. It knows the schema, the publisher prefix and the route prefix. It does not know references between services, routes and permissions, duplicate IDs, version ranges, migration policy, SDK compatibility or extension point contracts. An author learns of those when the Registry refuses the package, and then as a bare code such as `REFERENCE_UNKNOWN`.
- **Creating a plugin without Python tooling or a network.** Rendering a template needs cookiecutter 2.6, installed from PyPI.

## What exists already

This PRD reuses these and does not replace them.

| Need | Existing tool | Gap |
| --- | --- | --- |
| Validate a manifest | `fp-registry validate-local` runs the admission rules offline | Prints only a code. The binary is the Registry service. |
| Scaffold | `plugin-template-{rust,typescript,python}` with cookiecutter | Needs Python and PyPI. |
| Package, sign, verify | The generated project's `tools/package.sh` and `tools/release.sh`; the platform's `tools/distribution/build-plugin.sh` and `check-plugin-package.sh` | Separate scripts per repository |
| Conformance and compatibility | The generated project's `tests/run.sh` and `tests/compat.sh` | None for the first slice |
| Install into a disposable platform | The generated project's `tests/install.sh`; `tools/distribution/install-plugin.sh` | CI only |
| Source index | `fp-registry sign-index` and `verify-index` | None |
| Operate an installation | `tools/installer/fp.sh` and `suite.sh` | For operators, not plugin authors |

## Goal

One static binary, `fp`, tells an author offline whether the Registry will accept a manifest and why not, and creates a plugin from a published template. Later slices put the existing packaging, conformance and installation steps behind the same command.

## Requirements

| ID | Requirement | Slice |
| --- | --- | --- |
| C-1 | **One set of rules.** `fp plugin validate` compiles the Registry's own source files for JSON parsing, the manifest schema, manifest rules, version ranges, SDK compatibility and extension point contracts. No rule is written twice. `fp` refuses a manifest exactly when these Registry rules do, with the same code. | 1 |
| C-2 | **Clear messages.** Every refusal prints the Registry's code and one sentence that explains it. A schema refusal also prints the JSON path and the reason for each error, at most 20. A JSON syntax error prints line and column. Values from the file are printed without control characters. | 1 |
| C-3 | **Contracts.** For every file that the manifest binds by path and digest, `fp` checks that the file exists beside the manifest and matches its digest, and that an extension point contract keeps to the version 1 profile. It follows no symbolic link below the plugin directory, and refuses a `plugin.json` that is a link. The all-zero digest that the templates use before packaging is reported as "not packaged yet" and is not an error. A frontend build output that does not exist yet is also a note. | 1 |
| C-4 | **Advice is not refusal.** What the Registry accepts but a release needs, such as a contract that is not valid JSON, is a warning. A missing `settings` declaration was one until the Registry began to refuse it (PRD 0066 S-2). Warnings do not change the exit status. | 1 |
| C-5 | **Scaffold from the published templates.** `fp plugin new` renders a local checkout of any of the three templates, application or provider. For the same answers the files, their contents and their executable bits equal cookiecutter 2.6.0's output. | 1 |
| C-6 | **Refuse before writing.** Bad answers, an unknown template version, a symbolic link in the template and an existing destination are refused before any file is written. The rendered manifest must pass C-1. A failed write leaves no partial project behind. | 1 |
| C-7 | **No template code runs.** `fp` never executes a template's hooks. It knows the hooks of the published templates by SHA-256 and performs the same steps itself. A template with other hooks is refused with advice to use cookiecutter or a newer `fp`. `fp` renders only the part of Jinja that the published templates use (`if`, `else`, `endif`, names, strings, comparisons, `~` and the filters `lower`, `replace` and `tojson`) and limits sizes, so a hostile template cannot hang or crash it. | 1 |
| C-8 | **Offline and unprivileged.** Slice 1 has no network code, no Docker access and no controller, Registry or operator credentials. It works in a container with no network, no capabilities, a read-only root and a non-root user. | 1 |
| C-9 | **No keys.** No command reads, creates, prints or exports a private key. Slice 1 has no option that takes a key. It opens only the manifest, the files the manifest binds, and the template. | 1 |
| C-10 | **Exit status.** 0 for accepted, 1 for refused, 2 for wrong usage. Results go to standard output, refusals and warnings to standard error. | 1 |
| C-11 | **Location of rule refusals.** Refusals beyond the schema, such as `REFERENCE_UNKNOWN`, also name the JSON path. This changes the return type of the Registry's `manifest.rs`, which PR #259 also edits, so it follows that PR. | 2 |
| C-12 | **Package and conformance.** `fp plugin package` produces byte-identical packages for identical inputs, and `fp plugin check` runs the template's service and compatibility tests. | 3 |
| C-13 | **Signing.** Signing asks an external signer for a signature over the canonical manifest. The key never enters `fp`. | 3 |
| C-14 | **Local platform and install request.** Provision a disposable Compose or K3s platform and submit an ordinary install request to it. `fp` holds no controller privileges; an administrator approves the request as for any package. | 4 |
| C-15 | **Publishing.** Only to a repository the operator configured, and only after an explicit confirmation of the repository and version. Never by default. | 5 |

## Acceptance

| ID | Req. | Criterion |
| --- | --- | --- |
| A-1 | C-1 | A test runs `fp plugin validate` and `fp-registry validate-local` on the same good and bad manifests. Verdict and code agree on each. |
| A-2 | C-2 | Invalid JSON, a duplicate member, a file over 256 KiB, a schema error, and each rule code print the code, an explanation and, for schema errors, the path. Escape sequences in a manifest do not reach the terminal. |
| A-3 | C-3, C-4 | A changed contract file, a missing contract, a contract behind a linked file or parent directory, a linked `plugin.json` and a bad extension point contract are refused. An unpackaged digest, a missing `main.js` and a missing `settings` list are not. |
| A-4 | C-5 | For the three templates at pinned commits, each as application and as provider, `fp plugin new` and cookiecutter 2.6.0 produce identical trees, with default and with awkward answers. |
| A-5 | C-1, C-5 | `fp plugin validate` accepts each project from A-4. |
| A-6 | C-6, C-7 | Every answer that the templates' own check refuses is refused by `fp`. So are a changed hook, a symbolic link (also in place of the project or `hooks` directory), loops, macros, long or deep expressions, long answers and values, oversized templates, an existing destination and a link planted at the temporary name. After each refusal the output directory is unchanged. |
| A-7 | C-8, C-9 | All tests of the binary run with `--network none --read-only --cap-drop ALL` as a non-root user. The dependency tree has no network client. |
| A-8 | C-12 to C-15 | Written with each later slice. The complete PRD needs a Svelte and API plugin scaffolded, packaged, signed and running through Compose and Helm without a change to core source. |

## Traceability

| Requirement | Acceptance | Status |
| --- | --- | --- |
| C-1 | A-1, A-5 | Implemented: `cases.py`, 27 manifests against `fp-registry validate-local`; `run.sh` compares the crate versions; SDK ranges in a unit test |
| C-2, C-10 | A-2 | Implemented: `cases.py`; the unit test `every_registry_code_is_explained` |
| C-3, C-4 | A-3 | Implemented: `cases.py`, contract file cases |
| C-5 | A-4, A-5 | Implemented: `cases.py`, 12 projects against cookiecutter 2.6.0 |
| C-6, C-7 | A-6 | Implemented: `cases.py`, refused answers, templates and destinations |
| C-8, C-9 | A-7 | Implemented: `run.sh`, container flags and the lock file check |
| C-11 | A-2, extended | Open, after #259 |
| C-12 to C-15 | A-8 | Open, after 1.0 |

`bash components/cli/tests/run.sh` runs all of it. The first complete local run passed on 2026-12-28 on AMD64.

## Owner decisions

All answers are **provisional** until the owner confirms them.

| ID | Question | Recommended answer (provisional) |
| --- | --- | --- |
| D-1 | What is it called, beside `tools/installer/fp.sh`? | `fp`, with plugin commands under `fp plugin`. `fp.sh` stays the operator's installer script. |
| D-2 | Where do the templates come from? | A local checkout named with `--template`. The templates keep their own releases, and `fp` downloads nothing. |
| D-3 | How do authors get `fp` before 1.0? | They build it from this repository with Docker. A published binary waits for stable releases ([0040](0040-official-container-distribution.md)). |
| D-4 | May `fp` run a template's hooks? | No (C-7). A changed hook then needs a new `fp`. That is the price of not running downloaded code. |
| D-5 | Which slices come before 1.0? | Slice 1, and slice 2 if #259 merges in time. Slices 3 to 5 wrap scripts that already work. |
| D-6 | May `fp` ever hold a signing key? | No (C-13). |

## Non-goals

- Replacing the templates or cookiecutter, or operating an installation.
- Signature, trust and image checks in slice 1. `fp-registry verify-package` does those on a finished package.
- ARM64 binaries before stable 1.0 ([#246](https://github.com/fuzzypeanut/fuzzypeanut/issues/246)).

## Dependencies

[Manifest contract](../../contracts/plugin-manifest.md), [ADR 013](../../docs/developer-ecosystem-adr.md), [PRD 0003](../Done/0003-registry-routing-lifecycle.md) and [PRD 0004](../Done/0004-shell-design-sdks.md), all done.
