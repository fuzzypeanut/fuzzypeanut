# Foundation dependency and verification graph

Arrows below are evidence prerequisites for the dependent gate. Independent design, coding and contract fixtures may proceed as soon as their applicable inputs are settled.

```text
0001 infrastructure ──> 0002 Rust component conformance ──> 0003 gateway integration
                   ├──> 0003 registry + artifact admission ─┬──> 0003 gateway integration
                   └──> 0003 reconciler + adapters <────────┘
0002 public contracts + 0003 route/catalog contracts ──> 0004 Shell/SDK component work
0002 verified internal services + 0003 integrated gateway/catalog ──> 0004 browser integration
0001 deployment + 0002/0003 security evidence + 0004 Shell/SDK ──> 0005 integrated product scenario
```

The reconciler consumes admitted artifacts, typed templates and scoped authorization. Adapter unit, failure and reconcile tests do not depend on a live Shell or browser. Registry must validate declaration, namespace, digests, trust, permissions, architecture, limits and signatures before active catalog inclusion. Gateway resolves from that catalog after identity/workload proof and current authorization. Deployment adapters use separate scoped privileges under ADR 004. Keep all four strands under 0003 as separately reviewable work packages, with independent checklists for **registry and artifact admission**, **gateway**, **durable reconciliation**, and **Compose/Helm adapters**. Separate registry contract review from artifact-admission review if they need distinct owners. No renumbering or automatic merge.

0002 verifies canonical identity, local credential and federation flows, direct browser-independent protocol conformance, scoped authorization, audit and real dependency integration. Test fixture clients may exercise HTTP, TLS and assertions without a later UI. 0003 verifies actual gate mediation and deny-on-policy-failure. 0004 proves real Shell login, provider and account UI, tested keyboard/accessibility, SDK behavior, gateway mediation and trusted bundle lifecycle. 0005 runs fresh end-to-end user journeys and independent signed plugin lifecycle on both targets. Direct 0002 tests do not replace the last three gates. None require a completed 0005 journey before component qualification.

## PRD 0005 approved Contacts Starter

Build **Contacts Starter** as the approved native conformance plugin and preserve every independent packaging and security case. Provide a real personal address book with persistent authorized list, create, read, edit and delete operations for basic name, email and phone data. Exercise two-tenant negatives, independent database migrations, disabled/re-enabled navigation and access, retained data, safe failure, optional capabilities and containerized installation without changing core sources.

Scaffold, build, package, sign and separately install the artifact with the approved workflow and verify schema, signatures and rejection cases. Retain a reproducible small scaffold/signed fixture for SDK regression where useful. Defer advanced Contacts scope to its native application PRD under the full specification, including organization address books, sharing and provider integrations as applicable. Complete product scenarios separately. Keep advanced capabilities in the dependency-ordered native Contacts PRDs so they do not delay the signed installation and lifecycle gate.

PRD 0002 is integrated for controlled AMD64 development at `dd04d71`. Its measured identity revocation gate enables PRD 0003 integration work. PRD 0003 owns withdrawal across independently owned trust authorities and must condition route eligibility on verified enforcement. Record partial withdrawals so the controller can retry outstanding authorities without re-admitting a retired key. Gateway and lifecycle conformance must still run before PRD 0003 integration. Production release remains separately blocked.

### Proposed Contacts product increments

[Specification §11.3](../SPECIFICATION.md#113-contacts) owns the full product scope. This sequence proposes checkpoints for the native Contacts application work. [PRD 0005](../prds/Done/0005-conformance-plugin.md) continues to own platform conformance independently, including install, lifecycle and the deployed foundation checks.

| Increment | Independently usable outcome | Dependencies and verification |
|---|---|---|
| 1. Find and browse | Search names, emails and phone numbers across the entire personal book. Sort consistently by display name and offer a useful alternative such as last edited. | PostgreSQL indexes and stable tenant- and actor-bound pagination. Verify search and sort beyond one page, no foreign matches and keyboard operation. |
| 2. Complete contact profiles | Add structured names, organizations, titles, notes, photos, and multiple labeled emails, numbers and postal addresses. Existing contacts remain editable. | Expand the app-owned schema. Use the approved storage path when photos require it. Verify migration, field ordering, validation, display and permissions. |
| 3. Organize and share | Create multiple personal books and shared organization books, with explicit reader and editor access. Organize contacts with groups and labels. | Reuse organization membership and resource authorization. Verify private defaults, shared edits, revocation, and no label, group or search disclosure across boundaries. |
| 4. Move and clean up | Import and export vCards. Preview import errors and probable duplicates, then explicitly merge selected records while preserving chosen fields. | Use a mature parser and bounded jobs where volume warrants them. Verify round trips, malformed files, retries, merge conflicts and preservation of historical messages and events. |
| 5. Connect applications and devices | Publish authorized contact suggestions for Mail and Calendar. Qualify CardDAV against real clients before offering support. | Apply the existing capability, client authentication, resource permission and interoperability requirements. Test supported reads and writes, revocation, sync conflicts, and behavior when Contacts or a consuming application is absent. |

Each completed product increment must be packaged, signed, verified and installed into persistent owner-dev. Keep synthetic development data separate from disposable conformance fixtures. Use the existing database and platform services until a measured application need requires a supporting service.

The owner approved the five increments with CSV alongside vCard, bulk selection and operations, server-side search, sorting and pagination, and representative application-level performance testing.

### Contacts owner usability and migration review

| Increment | Acceptance |
|---|---|
| Workspace and categories | Desktop shows global Shell navigation and separate Contacts navigation, list and detail panes. Narrow screens preserve keyboard access to each pane. Search is debounced and sorting and group and label filters update the paginated server list. Group and label suggestions are scoped to the readable address book. Editors can create and remove multiple categories. |
| Photo collection | Existing photos appear as primary images. Owners and editors can add validated photographs, select a primary, reorder, caption, view and delete them. List and suggestion responses stay free of photo payloads. Verify compatibility with old clients and publish only the primary to qualified single-image formats. |
| Guided file migration | Choose a writable destination and preview CSV or vCard mappings before applying. Show probable duplicates and explicit conflict choices. Provide export instructions for iCloud, iPhone and Android and qualify the generated files. |
| Authorized provider migration | Google People, Microsoft Graph and generic remote CardDAV imports use explicit per-user grants and approved destinations. Validate real provider registration, scoped read-only access, pagination, field mapping, repeat import by source identity and clear failure behavior. No writes to source accounts. Keep recurring synchronization separate. |
| Branding | Compare the live PNG bytes and computed styles with the repository originals. Validate actual header-size rendering in both themes with the unchanged root artwork. |

Keep the retained [PRD 0005 integration gates](../prds/Done/0005-conformance-plugin.md#controlled-development-qualification) separate from Contacts feature delivery. Provider qualification must preserve the existing [egress and credentials boundary](security.md).

The owner froze Contacts feature expansion for PRD 0005 at `1.0.0-dev.19`. The direct provider row follows the [Contacts migration PRD](https://github.com/fuzzypeanut/contacts/blob/main/prds/Todo/0055-contacts-provider-migration.md). CardDAV server qualification stays tracked in [PRD 0005](https://github.com/fuzzypeanut/contacts/blob/main/prds/Done/0005-2-contacts-carddav.md#remaining-carddav-work-by-gate).


### Contacts contracts on main

The private controlled-development baseline is merge commit `5783f4cc86835b0e458e0c183c5dff6abea97013` on local main. The owner approved qualification at `ac144be`. Downstream applications can use [Contacts recipient lookup 1.0.0](https://github.com/fuzzypeanut/contacts/blob/623fd85f299ea53f02c4a1cb58037d40d98e9181/contact-suggestions.openapi.json) with current actor, organization and address-book permissions. Support manual entry when Contacts is unavailable.

The [connected-device credential contract](https://github.com/fuzzypeanut/contacts/blob/main/prds/Done/0005-2-contacts-carddav.md#carddav-controlled-development-increment) is available on main. It requires fresh authentication, one-time credential presentation, individual revocation and current resource authorization. Contacts uses credentials scoped to CardDAV and selected books. Other protocols need their own purpose and resource scope. Contacts `1.0.0-dev.23` implements the mandatory CardDAV protocol requirements in source ([protocol increment](https://github.com/fuzzypeanut/contacts/blob/main/prds/Done/0005-3-contacts-carddav-protocol-conformance.md#protocol-conformance-increment)). These obligations remain tracked: client interoperability, workload provisioning, accessibility, production security, and complete-suite Compose and Kubernetes runs for dev.23 (their prerequisite, PR #48, has merged; the runs are not yet performed).

The cross-adapter uninstall limitation is deferred. Registry keeps a Kubernetes uninstall pending when an earlier Compose cleanup observation exists for the organization. [PRD 0061](../prds/Todo/0061-foundation-release-qualification.md) is the suggested destination for this limitation. Its scope is unchanged.
