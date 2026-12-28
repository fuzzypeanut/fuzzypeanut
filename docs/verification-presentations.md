# Presentations prototype assessment

The standalone source was evaluated read-only from `fp-slides-prototype/app`.
The adopted source begins at `6cb8ebb` on the dedicated Presentations branch
from approved main `5444a0a`. Production release remains blocked.

| Area | Finding and evidence |
|---|---|
| Architecture and model | Svelte 5 with typed, serialized presentations, separate geometry and rendering, stable object IDs, and reusable storage adapters. The native Shell uses the original editor and renderer. |
| Layout and correctness | CSS-pixel geometry and themed rendering drive editor, thumbnails and show. Existing Chromium tests check text editing and formatting, selection, movement, resize, rotation, snapping, grouping, layer order, and slide reordering. |
| Layouts and objects | The model and editor support masters, layouts, themes, shapes, charts, tables and raster images. The tests exercise layouts, table cell editing and chart data. The available shapes, chart types and table styles are bounded. |
| Playback | Presenter notes, next-slide preview, timer, hidden slides, transitions and animation builds passed the Chromium suite. The animation model uses timed effects, with a reduced-motion path. |
| Revisions | Immer patches and coalesced undo/redo remain internal to the editor. Native persistence writes independently versioned metadata, slide and asset parts. The REST API applies owner and tenant checks, strong revision preconditions, idempotent write receipts and append-only revision history. |
| Interchange | The prototype passed native JSON and supported PPTX/ODP round trips and PDF export fixtures. This establishes internal fidelity for tested subsets. PowerPoint and Impress client fidelity remains unverified. The editor keeps source notes, fidelity reports and format limitations visible in its documentation. |
| Accessibility | Keyboard navigation and shortcuts, presenter controls, reduced motion and narrow layouts have prototype coverage. Full screen-reader and WCAG qualification remains open. |
| Nonfunctional controls | Standalone comments and sharing adapters offered local placeholders. Native personal Presentations does not surface those workflow controls. Browser-local collaboration is inactive in the native editor. |
| Security | Native boot does not write a deck implicitly, and hosted saves use the signed route. Imported text styling is escaped and restricted, external image addresses are ignored in stored documents, automatic remote image fetching is unavailable in native mode, and Office archive import applies explicit compressed and expanded byte limits. Unit fixtures check those boundaries. |
| Licensing | The prototype declares AGPL-3.0-or-later. Locked frontend packages use MIT, ISC, Apache, Zlib and OFL grants or compatible license choices. Fonts are included locally. The adopted dependency and font notices are in the component, with no proprietary artwork included. Public packaging and distribution review remain part of production qualification. |

The original prototype passed `npm run check`, 34 unit tests, and 26 Chromium
tests. One screenshot capture is intentionally opt-in. On the original
300-slide fixture, initial load was 334 ms, slide-switch p95 was 38.2 ms,
and the JS heap was 21.1 MB. Those numbers describe the standalone fixture.
The hardened source passed type checking with zero errors and warnings, 37
unit tests, and 26 Chromium tests. The three added tests cover formatted
markup, corrupt archive metadata and validation of stored image addresses.

An automated npm advisory submission was declined by the approval reviewer
because it would disclose dependency-manifest data to an external service.
Public advisory pages were consulted independently. That limited review does
not substitute for an approved complete advisory scan.

## Signed Increment 1 qualification

Both isolated targets admitted Presentations `1.0.0-dev.3` with candidate
`sha256:820fff740e912bb2d205fd847c689b681eca0ec530562592de8d7cb86daad041`.
The pinned AMD64 runtime image was
`sha256:754a014e457f48d3e6cbc231cf5c4ac342b4d87e80558f0ae468e5be25069f37`.
Each target used a private operator publisher and exact-fence workload credentials
projected through the existing controller. Compose used loopback-only
listeners. The Helm Shell, controller and workload ran in Restricted
namespaces. A controller identity was denied an arbitrary deployment and
could neither read Secrets nor approve egress. The separate activator
verified workload readiness before publishing routes.

The full authenticated browser flow ran on Compose dev.2 and Restricted K3s
dev.3. Compose dev.3 reran the persisted and large-deck flows after the native
diagnostic hook was removed and editor memory was cleared on unmount.
Chromium opened the personal library without creating a deck. They created a presentation, followed its direct link, edited slide
text, saved automatically, entered playback and returned to the library.
Grid view rendered a slide thumbnail. Search, rename, duplicate and delete
operated on real persisted presentations. The service returned the original
revision for an identical retry, HTTP 409 for a conflicting request ID,
HTTP 412 for a stale revision and HTTP 428 for an omitted revision. The
separate owner session could not read the first owner’s presentation, and a
different organization could not access its route.

Compose restarted the workload, and Restricted K3s replaced its pod. Both
preserved the edited deck and revision history. The editor reopened in light
and dark Shell themes. Both platform Audit authorities received actor- and
resource-attributed create, save, rename, duplicate and delete events without
slide content. The Compose outbox drained after its disposable Audit listener
was connected to the private workload network.

| 300-slide signed fixture | Compose | Restricted K3s |
|---|---:|---:|
| Open through the Shell | 2,832 ms | 3,911 ms |
| One-slide update body | 1,605 bytes | 1,605 bytes |
| One-slide commit round trip | 66 ms | 64 ms |

The hosted fixture used repeated editable slides and an embedded image in
separate storage parts. It verified historical part reads after mutation.
These are representative single-session measurements. The initial cold
automation attempt timed out; subsequent cold authenticated opens succeeded.
The measured Compose run started from the running signed library. Load and
concurrency envelopes require further production qualification.

Build and fixture entry points are `npm run check`, `npm test`,
`npm run build:native`, `npm run build`, `npm run test:e2e`, the component
Dockerfile and `qualification/native-browser.mjs`. The latter expects
synthetic native identities and scoped policies in the disposable installation.
Use its `persisted` and `large` phases after the initial signed browser run.

The native editor uses the Shell’s theme. PNG, JPEG, GIF, WebP and BMP
are the supported embedded image types. In-app import is bounded by the
Gateway for the initial create request, and routine autosaves write revised
parts rather than serializing a full presentation. A larger initial import
and multi-editor conflict merging remain to be qualified. A stale save
can be recovered by downloading a native copy. The presenter in-window
workflow passed testing; native cross-window audience synchronization and
screen-reader use remain unqualified. External PowerPoint and Impress
fidelity and complete production dependency advisory verification remain
open.

The original qualification was isolated from local main and persistent owner-dev.

## Persistent owner-dev integration

Presentations Increment 1 was integrated at `b96f93f` from approved main
`5444a0a`. Owner-dev runs `1.0.0-dev.3` as candidate
`sha256:55ef29b1a3e725ba1775ac2a0c04ce752a21aa1c1a1f209c2be034ebed8e558e`. The backend, frontend and contract match the qualified
artifacts. Only the publisher key ID and its signature differ from the
original disposable signature. The exact owner-dev signed manifest passed
Registry verification and the full signed browser, restart, themes and
300-slide regressions in a fresh isolated Compose installation. One slide
update used 1,605 bytes and committed in 59 ms. Only the
public verification key was transferred to that installation.

The operator verified all five active recovery packages and private
PostgreSQL and runtime backups before retirement. The existing PostgreSQL
cluster and named volume were preserved. The new `fp_presentations` database
received migration 0001. Contacts, Calendar, Documents, Mail and
Spreadsheets retained their signed releases. The five previous workloads
were retired through the retained-data lifecycle and reactivated with
Presentations at Registry generation 86 with fresh exact-fence workload
credentials. The post-rollout records matched the backup for the existing
applications, credentials and policies, with the approved additional
Presentations grant for the owner. Shell listeners remained loopback-only.

An authenticated owner-dev browser opened all six applications and checked
their protected routes. The Presentations library opened empty for the
temporary actor and created no deck until **New presentation** was clicked.
The editor saved a text change in a 9,133-byte incremental request, displayed it in
a real slide thumbnail, showed revision history and played the deck. The
same presentation reopened at its original direct link with the saved
content. Library and editor were checked in light and dark Shell themes.
Platform Audit recorded actor-attributed create and save actions. Temporary
test access was withdrawn after verification.

Open [Presentations in owner-dev](https://fp-app.localhost:18443/apps/owner-contacts/org.example.presentations).
Increment 2 awaits separate authorization. Production release remains blocked.

## Workspace and collaboration

The signed `1.0.0-dev.6` candidate is
`sha256:f099d6f6d5189da8fb23b1f82452e80ba2b10883611666e100ff36170e6e3b2b`.
Both disposable deployments admitted the same package digest with independent
fixture publisher keys. Local main and persistent owner-dev were outside
qualification. Owner-dev continues to run Increment 1.

| Check | Evidence |
|---|---|
| Shell and library | Chromium kept the organization selector, navigation, and account access beside the editor. At 1280 × 720, the editor started at x=196 and the navigation ended at x=184.5. The document width was 1280. The editor changed from RGB (248, 249, 250) to RGB (31, 31, 31) while the slide background stayed constant. Both themes and the 430-pixel workspace were visually inspected. At 430 pixels, all editor menu controls fit and the slide canvas retained 318 pixels. Personal, Recent, Shared and Starred browsing passed. Stable links, return-to-library, application-directory navigation, real slide thumbnails, search, rename, duplicate and delete passed. |
| Sharing and review | Two authenticated accounts exercised viewer, commenter and editor permissions, object comments, replies, resolution, revision restoration, document denial, and tenant denial. Independent Authorization group admission and membership withdrawal were exercised in Compose and Restricted K3s. The editor closed on the next sync after an access denial. Audit accepted sharing, review and content mutation events on both targets. |
| Collaboration | Two authenticated browser sessions edited different slides concurrently and retained user-scoped undo and redo. Concurrent signed API writes to distinct objects on the same slide merged at a stale base. Overlapping writes returned HTTP 412. Attempted replay after withdrawal was denied. Active object selections were visible in the other session and cleared after revocation. An interrupted synchronization connection caught up after reconnecting. |
| Offline and presenter | An interrupted browser write produced an encrypted draft. After reload and a fresh authorized key lookup, the owner restored and saved it. A viewer could not retrieve a draft key. Authenticated presenter and audience windows synchronized navigation and closing on both targets. |
| State and workload | Both targets retained the presentation and revision history after restarting the dev.6 workload. Restricted K3s also retained data during the signed replacement. A 300-slide Compose fixture opened in 3,454 ms. A 1,199-byte incremental edit committed in 61 ms. This is one controlled measurement. |

Run `npm run check && npm test && npm run build:native` in the Node container.
The final source produced zero Svelte diagnostics and passed 37 tests. The
authenticated test entry point is `components/presentations/qualification/native-browser.mjs`.
Run it with the isolated Shell origin and synthetic account fixtures for the
main checks, then with `persisted`, `large`, `extended` or `group` as
applicable. For the group scenario, install a disposable organization policy
and admit the app route to its stable group ID, then remove membership after
the browser writes its `group-observed` marker.

The exact workload credential bundle needs a stable, independent 32-byte
base64url `draftKey` value for the installation to recover encrypted drafts
across workload replacements. Recovery requires current editor access and is
scoped to the account, organization and presentation. The group admission is
organization specific through the existing Authorization contract.
Synchronization uses short polling and revision-pinned parts. If the Shell cannot reach organization discovery, it follows its existing fail-closed lifecycle. The encrypted draft is available on reopening after authorization returns. Ordinary object
edits send only affected objects. Undo retains the independent suffix of the
local history when a remote change overlaps earlier entries.

Switching across all six native applications with this exact candidate is
still outstanding. The disposable browser fixtures installed Presentations
and exercised the application directory plus the return path to an existing
deck. Presenter synchronization with session expiry on Restricted K3s ([Compose
passed](verification-prd-0061-application.md#presenter-and-audience-windows)), sustained enterprise
performance beyond the [PRD 0061 application
gates](verification-prd-0061-application.md), accessibility, external PowerPoint and Impress fidelity, public
redistribution, dependency advisories and production gates remain open.

## Combined Office and collaboration release

Presentations `1.0.0-dev.7` was built from `7812c70`. Qualification used the
existing API image and migration revision `0002`. The backend, migrations and
Rust SDK inputs match the qualified dev.6 release.

- Package digest `sha256:0dbff6aa7b7adda5aef17f46da102c86f3161832566b0ae659209524f704071e`
- Browser module `sha256:22c52f2b7d5d0769dc970f20f786ca618c16b4abf23ca5b769a9060f49ba0a9a`
- API image manifest `sha256:e04471cb2cf0c70b12b9f950af19d3579b91e781947d8187ce6dcaf388b9783a`
- Handoff archive SHA-256 `5d51c3510f884d9216ab06718a7c5c3d70a6b2ffb270b0efad47ead68832211a`

The Registry verified matching package digests under the independent
qualification publishers in Compose and Restricted K3s. Each target activated
through the supported lifecycle and retained the existing presentation and
revision history on replacement. K3s used Restricted namespaces, a nonroot
workload with `RuntimeDefault` seccomp and a private ClusterIP Shell service.
The archive contains the Compose-signed manifest, its public publisher record,
the addressed package blobs and the pinned API image archive. The Registry
also verified the exported archive contents offline. Coordinated integration
requires publisher admission in the destination environment.

| Area | Signed verification |
|---|---|
| Editor and Shell | Authenticated Chromium exercised stable editor links, workspace navigation, organization and account access, light and dark themes, narrow layout, thumbnails, library operations, and autosave on both targets. Slide colors stayed independent of the workspace theme. |
| Collaboration and access | Both targets passed individual and group permission withdrawal, viewer key denial, anchored comments, history and restoration, conflicting and disjoint writes, concurrent native editing, user-scoped undo and redo, reconnect, collaborator selections, encrypted draft recovery, and presenter and audience synchronization. Audit received the corresponding application mutations. |
| Office formats | Chromium verified the signed module digest, imported Impress-authored PPTX and ODP business and chart decks, edited native text, reloaded to verify persistence, and downloaded PPTX, ODP, and PDF. Four editable charts and the table remained in each imported chart deck. |
| Independent clients | Offline Impress 7.4.7.2 reopened the four Office downloads from each target and confirmed edited text, chart values, categories, tables and slide dimensions. Poppler extracted the edited text from both signed PDF downloads and confirmed six pages at 720 × 405 pt. |
| Bounded save | One isolated Compose measurement opened 300 slides in 5,226 ms and committed a 1,199-byte edit in 80 ms. |

The exact-source container ran `npm run check && npm test && npm run build:native`.
Svelte reported no diagnostics. Forty-one tests passed and the opt-in
independent-client fixture test was exercised separately through the signed
browser and Impress workflow. The browser entry point
`components/presentations/qualification/native-browser.mjs` ran the default
regressions and the `persisted`, `extended`, `group`, and `formats` modes
on both targets. Formats mode uses the two Impress-authored business files and
two chart files in `/state/office`, plus the pinned frontend hash through
`FP_PRESENTATIONS_ENTRY_SHA256`. The Compose fixture also ran `large`.

[Office interoperability limits](https://github.com/fuzzypeanut/presentations/blob/798b7e1edced8d5ed655d7e56ec29e7f6127377c/docs/INTEROP.md)
remain applicable, including PowerPoint fidelity, advanced animation effects,
per-master themes and PDF font fidelity. Hosted imports open the new deck
directly. Their fidelity limitations are documented in the format guide, and
export warnings appear in the editor. The full six-app navigation check remains
open because the disposable fixtures contained only Presentations. Local main
and persistent owner-dev were outside qualification. Production release remains
blocked.

## Combined owner-dev integration

Presentations `1.0.0-dev.7` was deployed in `owner-contacts` from integration
merge `b7e1043cbffb576279099d1b98ca684335c53ee4`, which combines approved
Files baseline `ea90f55` and the qualified Presentations branch at `8af21e5`.
[Live application](https://fp-app.localhost:18443/apps/owner-contacts/org.example.presentations)

| Package identity | Value |
|---|---|
| Owner-dev Registry candidate | `sha256:97e42ab7ae3db3be4861a64276ed23c1301011cdf3422aed7c7e7c63c1a1153a` |
| Qualified API image | `sha256:e04471cb2cf0c70b12b9f950af19d3579b91e781947d8187ce6dcaf388b9783a` |
| Qualified browser module | `sha256:22c52f2b7d5d0769dc970f20f786ca618c16b4abf23ca5b769a9060f49ba0a9a` |
| Registry generation | `125` |

The existing owner-dev publisher signed the exact qualified package contents.
The publisher record remained unchanged. The current Registry verified and
staged the replacement and each of the seven recovery releases before the
first withdrawal. Private PostgreSQL and runtime configuration backups were
created and checked for readability. The Presentations expand migration
reached revision `0002` before withdrawal.

The canonical stateful lifecycle retained each application's data and brought
the seven workloads back at one final Registry generation. Contacts and Mail
activated before consumers. Files retained the existing storage provider and
access inputs, and Calendar and Mail retained their capability bindings.
The existing owner-dev Shell image was reused. Its Presentations navigation
entry uses the current shared Shell icon until a Shell image refresh carries
the integrated icon asset.

- Authenticated Chromium switched from the presentation editor through
  Contacts, Calendar, Documents, Mail, Spreadsheets and Files, then returned
  to the same presentation via the Shell. All seven served authorized API
  requests. Light, dark and narrow editor screenshots showed the persistent
  Shell controls, and the slide colors stayed constant through theme changes.
- Two synthetic accounts exercised individual and group sharing, withdrawal,
  comments and replies, concurrent browser editing, conflicting writes,
  revision history, undo and redo, presence, and reconnect. The presenter
  window synchronized with the audience window. An interrupted autosave
  recovered through the encrypted browser draft. The
  `presentations-review` group is admitted only for the Presentations route
  in `owner-contacts` and has no temporary membership.
- The signed editor imported Impress-authored PPTX and ODP decks, saved
  native edits, retained them on reopening, and exported PPTX, ODP and PDF.
  Impress 7.4.7.2 reopened both edited Office files and both chart decks.
  Poppler extracted the edited PDF text and confirmed six 720 × 405 pt pages.
- The existing presentation rows, slide parts and revision receipts matched the
  pre-rollout snapshot. Selected pre-existing data and credentials across all
  applications were checked against the backup. The PostgreSQL container,
  cluster and volume, object storage container and volume, private storage
  network, and app/admin loopback listeners retained their identities.
  The five temporary verification decks were removed through the application.
  The synthetic accounts were disabled and unlinked, and their grants and
  local credentials were removed.

This closes the seven-application owner-dev navigation check. Additional
Presentations feature development is frozen.
[Office compatibility and fidelity limits](https://github.com/fuzzypeanut/presentations/blob/798b7e1edced8d5ed655d7e56ec29e7f6127377c/docs/INTEROP.md)
and the outstanding licensing, advisory, accessibility and production checks
remain in force. Production release remains blocked.
