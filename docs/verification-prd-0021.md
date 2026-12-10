# PRD 0021 verification: SDK contract completion

[PRD](../prds/Done/0021-sdk-contract-completion.md) · [SDK compatibility, migration and release](sdk.md) · Pull request #56, stacked on #53

## Scope verified

- **TypeScript** generates Shell v1 (64 operations), Appearance v1 (5) and plugin-configuration v1 (2). The established facades call the generated operations.
- **Rust and Python** generate Authorization v1 (2 operations), the office-resources capability (11) and the recipient-discovery v1 models.
- **All three SDKs** share the same error-envelope, mutation-outcome, cursor and idempotency behaviour. Each is tested against `contracts/shell/sdk-fixtures.json`.

## Local commands

All commands ran in the repository's pinned images (Python `python@sha256:168d3a5d…`, Node `node@sha256:49f7adaf…`, Rust `rust@sha256:c0a38f56…`) on 2026-12-10.

| Command | Result |
|---|---|
| `python -B contracts/conformance/generate_sdk.py --check` with PyYAML from `generator-requirements.lock`, network disabled | Exit 0: `PASS 10 generated SDK files; operation coverage authorization=2, office_resources=11, recipient_discovery=0, shell=64, appearance=5, plugin_configuration=2` |
| `cargo test --locked -j 4` in `components/sdk-rust` | Exit 0. `wire`: 9 passed. `https`: 1 ignored, because it runs in the HTTPS suite |
| `python -B -m unittest discover -s components/sdk-python/tests -p test_wire.py` | Exit 0: 10 tests OK |
| `npm ci && npm run build && node --test tests/wire.mjs` in a copy of `components/sdk-typescript` | Exit 0: 11 pass, 0 fail |
| `contracts/conformance/run-sdk-https.sh` | Exit 0. Every Python and TypeScript PASS line was printed, including 9 error cases each, cursor pages and idempotent replay. Rust `live_wire_conformance` passed. No SDK followed the redirect. The host's Docker address pools were exhausted by unrelated projects, so this run used a scratch copy that attaches to the default bridge instead of creating a network. CI runs the committed script unchanged |
| Shell `npm ci && npm run check && npm run build`, laid out as in `components/shell/Dockerfile` | `svelte-check` reported 0 errors and 1 pre-existing accessibility warning. Vite build exit 0. No Shell source changed |
| `npm pack`, `cargo package --locked --allow-dirty`, `pip wheel --no-deps` | Built `fuzzypeanut-sdk-0.1.1.tgz`, `fuzzypeanut-sdk-0.1.1.crate` (verified build) and `fuzzypeanut_sdk-0.1.1-py3-none-any.whl`. Each contains `LICENSE` |
| `cargo metadata --locked` for sdk-rust, contacts-starter, calendar, documents, spreadsheets, presentations, files and mail | Exit 0 for all 8 (lockfiles consistent with 0.1.1) |
| `docs/licenses/generate.sh` | Added `PyYAML 6.0.3 MIT test-only` to `python.tsv` |

## CI

The `sdk` job runs `bash tools/distribution/qualify-ci.sh sdk`:

1. `contracts/conformance/run-sdk-https.sh`: generator check, the TypeScript package build, and HTTPS conformance for Python, TypeScript and Rust.
2. Python wire fixtures.
3. A TypeScript build, then `node --test tests/wire.mjs`, `npm pack` and a license check.
4. Rust `cargo test --locked`, then `cargo package --locked` and a license check.
5. `pip wheel --no-deps` and a license check.

Changes under `contracts/` select every component suite. Results for #56 are below.

CI results on `acd3208` ([run](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48519009296)): `sdk` passed ([job](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48519009296/job/149101031721)). So did `changes`, `platform-identity`, every `service` job (contacts-starter, calendar, mail, documents, files, spreadsheets and presentations), every `frontend` job, and the container candidates on AMD64 and ARM64. `shell-browser` failed at `browser.mjs:1427`. That was a stale test expectation in the #53 commits this branch carried, which #53 fixed before it merged, not this change. The close-out push merges main, which includes that fix, and its run is the final record on #56.

## Owner decisions

- **Office-resources client in the workload SDKs:** kept. The office-resources contract moves import and export bytes through the browser, but the owner decided on 2026-12-10 to keep the generated Rust and Python client (11 operations).

## Remaining

- Publishing to crates.io, PyPI and npm needs owner authorization (decision D-3 of [PRD 0030](../prds/Todo/0030-component-repositories.md)).
- The previous-major support-window check does not apply until a stable release exists.
