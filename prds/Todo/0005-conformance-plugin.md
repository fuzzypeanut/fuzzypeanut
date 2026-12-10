# PRD 0005 — Native conformance plugin and Phase 1 verification

Contacts Starter is installed in persistent owner-dev. The owner accepted the evidence at `ac144be` and approved integration into local main for private controlled development. Production qualification remains open. [Increment verification](../../docs/verification-prd-0005.md). Verification and release are separate gates. Record exact commands, results and artifacts before review.

The owner accepted `1.0.0-dev.19` as interim product delivery and froze further Contacts feature expansion for PRD 0005. Direct Google People API, Microsoft Graph and remote CardDAV imports are tracked in the [Contacts provider migration follow-up](0024-contacts-provider-migration.md). Existing CardDAV interoperability and mandatory protocol requirements retain their recorded gates.

## Scope and entry gate

Independently built native conformance plugin with persisted tenant data, manifest and functional UI, and end-to-end Phase 1 evidence.

Dependencies. 0001–0004 verified for controlled development, applicable ADR approvals and release review.

Non-goals. Full C–E/L coverage of future shared services or implementation of the native product suite.

## Contracts and security

Plugin owns database, migrations and versioned resource API; uses published SDK, catalog, lifecycle, authorization and audit contracts. Supply known compatible and rejected package variants. Use the developer guide and the applicable CLI scaffold, validation and publication-independent build/test subset. Full publishing and diagnostics remain in DX-01 and do not gate the conformance fixture.

Enforce org/resource policy, safe failure, operator approval and retained data. Use local approved artifacts.

## Acceptance and traceability

| Source | Required observation |
|---|---|
| §§5–8, 10, 12–15; A–E, K, L (foundation scope) | Fresh deployments bootstrap/admin login and serve shell. Independently built plugin installs without core edits, persists tenant records, survives re-enable, retains data on uninstall and changes data only after explicit purge. Rejected candidates and failed upgrade preserve safe platform behavior. |

## Verification plan

Use complete real Compose and Kubernetes deployments, browser and API tests, two tenants and a separately built plugin. Record scenarios and remaining later-phase coverage.

Exercise offline fp_auth and a qualified optional OIDC provider against the same plugin and canonical actor. Verify provider migration preserves resource ownership, permissions and audit history with no plugin rebuild.

On Compose and Helm verify the conformance plugin's ordinary workflow with AI absent and with an unavailable optional capability. Confirm the shell omits the AI contribution and ordinary operation needs no GPU, inference provider credentials or AI egress.

Use Contacts Starter and verify every independent scaffold, package, sign, install, upgrade and lifecycle case. Full native Contacts scope stays in its application PRD. [Approved scope and follow-on requirements](../../docs/prd-dependencies.md#prd-0005-approved-contacts-starter)

Owner approved Contacts Starter. All independent scaffold, package/sign, installation, authorization, persistence, lifecycle and optional capability tests remain mandatory. Verify installation adds no external listener. Full Contacts requirements including advanced grouping, deduplication, import/export, interoperability and remaining specification workflows belong to the subsequent native Contacts PRDs.

## First owner-dev increment

| Obligation | Acceptance observation |
|---|---|
| Useful address book | A signed application appears in workspace navigation and a browser user can list, create, view, edit and delete a contact with name, email and telephone. |
| Isolation and durability | Contacts owns its database and migration role. Its runtime account cannot migrate or access platform tables. Contacts are private to the current canonical account and organization, with foreign IDs indistinguishable from absent records. Persistence survives a runtime restart. |
| Mutation safety | Stale revisions and altered idempotency replays fail. Exact retries return the original outcome. Each successful write durably records the canonical actor and tenant with the mutation. |
| Deployment | Independently build, sign, approve and activate by digest using the current controller. No public application or database listener. Deploy the verified increment into persistent owner-dev before the final Phase 1 conformance gate. |

All earlier PRD 0005 cases remain required for completion.

## CardDAV controlled-development increment

| Boundary | Required evidence |
|---|---|
| Connected devices | Fresh authentication, explicit book selection, one-time display, individual revocation and a per-device audit trail without secret values. |
| Identity and ingress | No browser-session issuance with device credentials. HTTPS-only, protocol and resource scope, current actor and organization policy, and suspension or revocation enforced on subsequent requests. |
| DAV application | Stable collections and contact identifiers, discovery and reports, vCard, strong ETags and conditional mutations, bounded XML and incremental synchronization including tombstones. |
| Interoperability | Distinguish protocol verification from actual Thunderbird, Apple Contacts and DAVx5 results. Retain the remaining Phase 1 qualification gates. |

### Remaining CardDAV work by gate

Each row names the earliest gate affected. Mandatory protocol work also gates any claim of full CardDAV conformance. The current loopback deployment remains an interim implementation.

| Classification | Outstanding requirement | Evidence needed |
|---|---|---|
| Blocking practical client interoperability | Qualify account setup and discovery from the server URL, personal and shared book selection, vCard field and extension round trips, CRUD, reconnect, bounded incremental sync and stale-write recovery with Thunderbird, Apple Contacts and DAVx5. Resolve client-visible gaps in property selection, privilege discovery or reports demonstrated by those runs. | Versioned per-client results through trusted HTTPS. vdirsyncer upload and deletion and Chromium credential checks are separate interim evidence. |
| Blocking controlled development integration | Run Contacts and connected-device scope checks through the complete Compose and Kubernetes installations. Verify tenant and book boundaries, shared-reader denial, withdrawal and suspension, signed lifecycle and failure cases with Contacts-owned data, and behavior when the capability or application is unavailable. | Real lifecycle and authenticated browser/API results. A restricted Helm Gateway discovery probe and disposable backend fixtures cover individual boundaries. |
| Blocking production release | Qualify remaining mandatory RFC 6352 requirements, including WebDAV Class 3 and ACL, address-object report advertisement, expand-property, mandatory filters and collations, nonstandard vCard properties and parameters, and conditional and protocol error semantics. Finish adversarial parser and resource-budget verification and the existing release gates. | Standards test matrix and repeatable cases on both deployment targets. Any item that affects the common-client or controlled-development cases above also gates that earlier milestone. |
| Optional protocol extensions | Additional negotiated formats, collations beyond the required pair, and optional reports on ordinary collections. RFC 6352 recommends vCard 4 and extended MKCOL. Track those interoperability recommendations separately from mandatory WebDAV methods and promote them if a supported client needs them. | Record the implemented and tested scope before advertising any extension. |

References: [RFC 6352 requirements](https://www.rfc-editor.org/rfc/rfc6352.html#section-3), [WebDAV](https://www.rfc-editor.org/rfc/rfc4918.html), [WebDAV ACL](https://www.rfc-editor.org/rfc/rfc3744.html), [sync limits](https://www.rfc-editor.org/rfc/rfc6578.html#section-3.7).

<a id="controlled-development-evidence-still-required"></a>

### Controlled-development qualification

| PRD 0005 gate | Evidence |
|---|---|
| Fresh installations and access | Fresh Compose browser bootstrap and signed Contacts. Restricted K3s used the Helm application Shell with the actual signed Contacts workload and disposable Compose fixture authorities and admin origin. Browser sign-in, authenticated CardDAV, two-organization isolation, shared-reader denial, and suspension passed. |
| Independent packaging and admission | Independent Contacts starter builds, signing and publication-independent package verification passed. Signed incompatible SDK, missing dependency, invalid manifest and missing grant cases were rejected. |
| Stateful lifecycle | Compose and the Kubernetes-only installation exercised withdrawal, retained uninstall, a failed SQLx migration, recovery of the prior signed release, and separately confirmed tenant-scoped purge with Contacts-owned records. A second tenant and new-scope records survived purge. |
| Providers and optional capabilities | Compose and the Kubernetes workload verified real Dex migration with the same canonical actor, ownership and journal history. Both targets exercised ordinary Contacts workflows with AI absent and a signed variant whose optional capability was unavailable. |

The owner approved this controlled-development qualification and its documented limitations. Preserve the documented fixture-projected credentials and manual provisioning, the cross-adapter uninstall limitation, practical CardDAV client qualification, mandatory protocol coverage, and all production release gates. [Evidence](../../docs/verification-prd-0005.md#actual-signed-contacts-through-helm-on-restricted-k3s)
