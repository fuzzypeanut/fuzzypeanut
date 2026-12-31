# License inventory and compatibility review

All original FuzzyPeanut software and documentation is licensed under [Apache-2.0](../../LICENSE). Brand assets are reserved separately ([TRADEMARKS.md](../../TRADEMARKS.md)). This directory records the licenses of everything FuzzyPeanut depends on or distributes, and explains how each license affects the Apache-2.0 objective.

| File | Contents |
| --- | --- |
| [rust-crates.tsv](rust-crates.tsv) | Every third-party crate in the Rust components of this repository, marked `shipped` (compiled into a binary) or `build-only` |
| [javascript.tsv](javascript.tsv) | Every npm package in the frontend lock files of this repository, marked `runtime` (may be bundled) or `dev-only` |
| [python.tsv](python.tsv) | Pinned Python test and conformance tooling. Nothing in Python is shipped. |
| [summary.generated.md](summary.generated.md) | License counts and the entries that need review |
| [generate.sh](generate.sh), [inventory.py](inventory.py) | Regenerate the inventory from the lock files, using pinned containers |

The applications and fp-auth are in repositories of their own. The licenses of what they ship, and of the Go modules in the object storage image, are in the notice bundle of each image, described [below](#notice-bundles-in-images). The review in this file still covers them.

Regenerate with `bash docs/licenses/generate.sh` after changing any lock file. The script downloads crate metadata from crates.io and license fields from pypi.org.

`sqlx-core` 0.8.6 (MIT OR Apache-2.0) is the only crate with a change of ours, two functions from its later release. Its source is in [third-party/](../../third-party/README.md), and the services take it from there. The inventory and the notice bundles list it like the published crate.

"Shipped" is conservative: it counts every normal dependency, including some that features may compile out.

## Result

**No dependency prevents distributing FuzzyPeanut under Apache-2.0**, and no dependency imposes copyleft on FuzzyPeanut's own code. Nearly everything is MIT, Apache-2.0, BSD, ISC, Zlib, Unicode or similar permissive terms. The exceptions are listed below with their dispositions.

### Weak copyleft (file-level): compatible, with obligations

| Dependency | Where | License | Disposition |
| --- | --- | --- | --- |
| `webauthn-rs`, `webauthn-rs-core`, `webauthn-rs-proto`, `webauthn-attestation-ca`, `crypto-glue` | fp-auth (passkeys) | MPL-2.0 | Used unmodified as separate files. MPL-2.0 covers only those files. Ship their notices and say where their source is available (crates.io). Any modification to those files must stay MPL-2.0. |
| `cssparser`, `dtoa-short` | Mail (HTML sanitizer) | MPL-2.0 | Same as above |
| `go-cleanhttp`, `go-retryablehttp`, `go-rootcerts`, `go-secure-stdlib/strutil`, `vault-client-go` (HashiCorp) | Object storage (VersityGW) | MPL-2.0 | Used unmodified, as separate files; any change to those files must stay MPL-2.0. VersityGW needs them to keep its accounts in Vault, which the suite does not use. Leaving them out would change its source. Another storage server was not evaluated, because changing to it would mean moving every installation's files. Companies can use and redistribute the image without publishing code of their own; whoever redistributes it passes on the notices, which name the source of these modules (the Go module proxy). |
| RabbitMQ (infrastructure image) | Optional infrastructure | MPL-2.0 | Runs as a separate, unmodified service |
| `lightningcss` | Office frontend build tooling | MPL-2.0 | Build tool only. Not distributed. |
| `axe-core` | Browser test image (`components/shell/tests/Dockerfile`), a dev dependency of the Shell | MPL-2.0 | Accessibility test engine, used unmodified. No permissive engine covers the WCAG rules as completely. Not distributed: the accessibility test fails if a script served by an installation contains it. |

### Dual licensed: we use the permissive option

| Dependency | License | Option used |
| --- | --- | --- |
| `jszip` | MIT OR GPL-3.0-or-later | MIT |
| `dompurify` | MPL-2.0 OR Apache-2.0 | Apache-2.0 |
| `self_cell` | Apache-2.0 OR GPL-2.0-only | Apache-2.0 |
| `rgbcolor` | MIT OR custom terms | MIT |

### Undeclared: resolved

`buffers` 0.1.1 had no license in its package or README, and its upstream repository no longer exists, so redistribution rights could not be established. It was reached only through ExcelJS → `unzipper` 0.10 → `binary`. Spreadsheets now overrides `unzipper` to 0.12.5 (MIT), which has no `binary` dependency. That override removed `buffers`, `chainsaw`, the deprecated `fstream` and about 100 legacy polyfill packages. All 313 Spreadsheets unit tests pass, and the shipped browser bundle is byte-identical. No first-party lock file now contains an undeclared package.

### Strong copyleft or source-available: test-only, or a decision is needed

| Component | License | Disposition |
| --- | --- | --- |
| `psycopg`, `psycopg-binary` | LGPL-3.0-only | Test harnesses only. Never installed in a shipped image. |
| `text-unidecode` (dependency of cookiecutter) | Artistic-1.0 or GPL | Only in the developer CLI's comparison test. Never installed in a shipped image. |
| Redis 8.6.8 (operator alternative overlay only) | RSALv2 / SSPLv1 / AGPLv3 (tri-licensed) | Resolved on 2026-12-08: no longer bundled. Valkey (BSD-3-Clause) is the default cache. Operators who choose Redis accept its terms. |
| Playwright image, cross-compilation image, GreenMail, CNCF Distribution 3.0.0 (`registry@sha256:6c5666b8…`, the OCI registry in the source-fetching tests) | Apache-2.0 | Test and development tooling only. Not distributed. |

## Dependency licensing policy

These rules apply to every new or upgraded first-party dependency, base image and bundled asset:

1. **Prefer permissive licenses**: MIT, Apache-2.0, BSD-2/3-Clause, ISC, Zlib, 0BSD, Unicode, CC0, BSL-1.0, OFL-1.1 for fonts, and comparable licenses.
2. **Weak copyleft** (MPL-2.0, EPL-2.0 and similar file-level or library-level licenses) only when no mature permissive alternative exists, used unmodified and isolated, and recorded below with the reason.
3. **Strong copyleft, network copyleft and source-available licenses** (GPL, AGPL, SSPL, BUSL, RSAL, Commons Clause and similar) must not be shipped in first-party artifacts or bundled by default. Development-only and test-only use is allowed when it is recorded as such.
4. **Dual-licensed dependencies** are used under their permissive option, and that choice is recorded.
5. **Undeclared or unverifiable licenses** are not allowed in shipped artifacts. Replace or remove the dependency.
6. Every exception is documented in this file, with its scope, the alternative considered and its effect on enterprise adoption and redistribution, and is approved in review. Regenerate the inventory (`generate.sh`) in the same change.

Third-party plugins are outside this policy and choose their own licenses.

## Distributed container components

| Component | Contents and licenses |
| --- | --- |
| First-party service images | `scratch` images containing one statically linked Rust binary and, for frontends, compiled JavaScript bundles. The binaries contain the shipped crates above, the Rust standard library (MIT OR Apache-2.0), musl libc (MIT) and Mozilla root certificates through `webpki-roots` (CDLA-Permissive-2.0). |
| Object storage image | A `scratch` image with VersityGW 1.12.0 (Apache-2.0), built from the unchanged upstream source, and a small start program. Both are static Go programs ([review](versitygw.md)). |
| Frontend artifacts | Bundled runtime npm packages (see `javascript.tsv`). Presentations bundles seven Fontsource font families under the SIL Open Font License 1.1, which allows bundling with software as long as the fonts are not sold on their own. |
| Infrastructure images, pulled by digest and not rebuilt | PostgreSQL 18.7 (PostgreSQL License), RabbitMQ 4.4.1 (MPL-2.0), Valkey 9.2.1 (BSD-3-Clause), OpenTelemetry Collector 0.156.0 (Apache-2.0). Their Debian base layers carry their own distribution licenses. |

Container SBOMs (SPDX) for qualified images are kept with the verification evidence (`docs/evidence/**/*.spdx.json.gz`). A release must produce an SBOM and a notice bundle for each published image.

## Notice bundles in images

Every distribution image built by `tools/distribution/build-image.sh` carries its notice bundle in `/usr/share/licenses/fuzzypeanut/<image>/`: `LICENSE`, `NOTICE`, `THIRD-PARTY-NOTICES.txt` with every third-party license text, the Rust standard library and musl notices for a Rust binary, and `components.cdx.json`, which the image SBOM includes. Application images also cover their signed frontend module. A signed package serves that module as one file, so a release also puts the module's own notices (`FRONTEND-NOTICES.txt` in the bundle) inside it as a closing comment, and refuses a module without them. `tools/distribution/notices.sh` generates the bundle from the locked dependency graph of the build: cargo-about for crates, `go list` for Go modules, the real Vite builds for bundled npm packages and fonts. The build fails on a license outside this policy, an undeclared license or a missing license text. [PRD 0040](../../prds/Todo/0040-official-container-distribution.md#increment-1-notice-bundles-and-sbom-coverage) describes the method.

The approved licenses and the per-crate exceptions above are also recorded, machine-readably, in [`tools/distribution/notices/about.toml`](../../tools/distribution/notices/about.toml), and for Go modules in [`go.toml`](../../tools/distribution/notices/go.toml). Change them together.

## Bundled assets

| Asset | License |
| --- | --- |
| FuzzyPeanut logo and favicons | Reserved brand assets (`LicenseRef-FuzzyPeanut-Brand`) |
| Lucide icons (Documents, Files) | ISC |
| Material Design Icons path data (Spreadsheets) | Apache-2.0 |
| Presentations icons, Documents favicon, sample illustrations | Original FuzzyPeanut work (Apache-2.0) |
| Fonts | Presentations: OFL-1.1, as above. Other apps use system fonts and ship no font files. |
| Screenshots and evidence | Original FuzzyPeanut work (Apache-2.0). All data shown is synthetic. |

## Provenance of the adopted Office editors

The Documents, Spreadsheets and Presentations frontends started as standalone prototypes. The project owner commissioned them for FuzzyPeanut through separate Craft Anything generation runs. The prototype run records were reviewed read-only:

- Each brief asked for an **original** FuzzyPeanut application, with Google Workspace and Microsoft Office as functional benchmarks only. Each required dependencies that permit free commercial and enterprise use, and none specified a project license.
- Each run's reference-material folder was empty. The session logs show no repository clones or source downloads. Third-party code entered only as declared npm dependencies, which keep their own licenses.
- The generating agent created each `package.json` from scratch, with a new name (`fuzzypeanut-documents`, `-spreadsheets`, `-presentations`), `private: true` and no author. In doing so it wrote `"license": "MIT"` (Documents, Spreadsheets) and `"license": "AGPL-3.0-or-later"` (Presentations) on its own initiative.
- The adopted source trees contain no third-party copyright or license banners and no vendored or minified third-party code.

The MIT and AGPL values were therefore **arbitrary declarations made during this project's development, not inherited licensing obligations**. The owner commissioned the work, so the Apache-2.0 decision replaces those declarations. The owner should confirm that no other party contributed to those runs.

AI-assisted generation leaves a general residual risk that short passages resemble existing code. No such passage has been identified, and the dependency notices remain authoritative for all third-party code.
