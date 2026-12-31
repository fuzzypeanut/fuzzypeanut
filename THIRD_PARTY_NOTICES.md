# Third-party notices

FuzzyPeanut is licensed under the [Apache License 2.0](LICENSE). It depends on third-party open-source software, each under its own license. Those licenses, copyright notices and attribution requirements are preserved and remain authoritative.

One third-party crate is vendored into this repository, with two corrected functions: sqlx-core 0.8.6 (MIT OR Apache-2.0, copyright 2020 LaunchBadge, LLC), with its license files, in [third-party/](third-party/README.md). All other dependencies are fetched by package managers from the committed lock files (`Cargo.lock`, `package-lock.json`, `requirements.lock`) during containerized builds. Container base images are pinned by digest.

## Inventory

The complete inventory and compatibility review is in [docs/licenses/](docs/licenses/README.md):

- **Rust:** 461 third-party crates are compiled into shipped binaries. They are MIT, Apache-2.0, BSD, ISC, Zlib, Unicode-3.0 or other permissive licenses, except seven MPL-2.0 crates used unmodified (WebAuthn in fp-auth; CSS parsing in Mail).
- **Go:** VersityGW, the object storage, with the 80 modules it is built from. They are MIT, Apache-2.0, BSD or ISC, except five MPL-2.0 modules used unmodified.
- **JavaScript:** 206 runtime packages may be bundled into frontends. They are almost all MIT or ISC. JSZip and DOMPurify are used under their permissive options, and the Presentations fonts are under the SIL Open Font License 1.1.
- **Python:** test tooling only. Nothing is distributed.
- **Container images and bundled assets:** listed with their licenses in the same review.

## Component notice records

| Component | Record |
| --- | --- |
| Documents frontend | [components/documents/THIRD_PARTY_FRONTEND.txt](https://github.com/fuzzypeanut/documents/blob/8a8831d430ca78feb6031080da60c88a04ff9696/THIRD_PARTY_FRONTEND.txt), [LICENSING.md](https://github.com/fuzzypeanut/documents/blob/8a8831d430ca78feb6031080da60c88a04ff9696/LICENSING.md) |
| Documents backend (including rquickjs/QuickJS) | [components/documents/BACKEND_LICENSE_INVENTORY.tsv](https://github.com/fuzzypeanut/documents/blob/8a8831d430ca78feb6031080da60c88a04ff9696/BACKEND_LICENSE_INVENTORY.tsv) |
| Spreadsheets | [components/spreadsheets/docs/LICENSES.md](https://github.com/fuzzypeanut/spreadsheets/blob/a1d606e3f8221e2e0e9061394d608127c9e425d7/docs/LICENSES.md), [DEPENDENCY_LICENSES.tsv](https://github.com/fuzzypeanut/spreadsheets/blob/a1d606e3f8221e2e0e9061394d608127c9e425d7/DEPENDENCY_LICENSES.tsv), [THIRD_PARTY_FRONTEND.md](https://github.com/fuzzypeanut/spreadsheets/blob/a1d606e3f8221e2e0e9061394d608127c9e425d7/THIRD_PARTY_FRONTEND.md) |
| Presentations | [components/presentations/docs/LICENSES.md](https://github.com/fuzzypeanut/presentations/blob/798b7e1edced8d5ed655d7e56ec29e7f6127377c/docs/LICENSES.md), [THIRD_PARTY_FRONTEND.md](https://github.com/fuzzypeanut/presentations/blob/798b7e1edced8d5ed655d7e56ec29e7f6127377c/THIRD_PARTY_FRONTEND.md) |
| Container image SBOMs (SPDX) | `docs/evidence/**/*.spdx.json.gz` |

## Before binary releases

Each published image and frontend artifact must ship a notice bundle that contains the full license texts and copyright notices of the third-party code it contains. That bundle must include the MPL-2.0 source availability statement and the OFL font notices. Producing these bundles is part of release qualification. Source publication does not require them: the only vendored third-party source, sqlx-core, contains its own license files.

`tools/distribution/notices.sh` generates these bundles from the locked dependency graph, and every distribution image carries its bundle in `/usr/share/licenses/fuzzypeanut/<image>/` ([docs/licenses](docs/licenses/README.md#notice-bundles-in-images)). The component notice records above are hand-maintained reviews; the generated bundles are authoritative for an artifact.
