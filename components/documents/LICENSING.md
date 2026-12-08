# Documents dependency and asset record

Documents is original FuzzyPeanut software, licensed under Apache-2.0 like the rest of the project. The owner commissioned its editor as a Craft Anything prototype. The prototype's `MIT` value was an arbitrary declaration made by the generating agent, not an inherited obligation ([provenance review](../../docs/licenses/README.md#provenance-of-the-adopted-office-editors)). The imported source tree includes its sample data and original favicon. Sample illustrations are generated directly by the sample module. Fonts resolve to system fonts and fallbacks, with no font files or font service shipped by this application.

The frontend inventory uses the locked package metadata and installed notices. Regenerate with `node collect-frontend-notices.mjs > THIRD_PARTY_FRONTEND.txt` after installing the locked dependencies. The non-development dependency graph contains MIT, ISC and Apache-2.0 declarations. `is-reference` 3.0.3 and `locate-character` 3.0.0 declare MIT without separate notice files in their installed packages. Confirm their bundle inclusion and upstream notice before redistributing.

The backend inventory records `cargo metadata --locked --offline --format-version 1 --filter-platform x86_64-unknown-linux-musl` from the pinned Rust build stage. The list includes build dependencies. Complete executable-specific notice collection and release SBOM and vulnerability dispositions before public distribution. Neither artifact requires a commercial license or external SaaS to run.

## Private controlled development

The owner explicitly authorized adoption and private owner-dev deployment. The supplied prototype declared MIT in its original `app/package.json`; that declaration was superseded by the project's Apache-2.0 license. Its checked-in favicon is a self-contained SVG of paths and rectangles. The sample's illustrations are produced by the supplied source, and the signed native entry point stages no separate artwork or fonts. The adopted sources preserve the license declaration and the locked dependency notices. The manifest scopes the package to development. Confirm the original first-party copyright notice and complete executable-level redistribution review before public release.

## Collaborative step validation

The Rust service includes rquickjs 0.11.0 and its bundled QuickJS runtime, with the MIT declarations recorded in the backend inventory. The validator compiles the already-locked ProseMirror schema and transform libraries from the editor's source. Public release qualification must include the embedded engine and server-side bundle in the executable SBOM, vulnerability disposition and redistribution notices.
