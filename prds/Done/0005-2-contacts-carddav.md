# PRD 0005-2 — Contacts CardDAV controlled-development increment

Status: **Done.** Increment 2 of [PRD 0005](0005-conformance-plugin.md), which holds the shared context. The owner accepted the controlled-development qualification at `ac144be`, and the complete-suite `carddav` phase passed on Compose and Helm, AMD64 and ARM64 ([evidence](../../docs/verification-prd-0005.md#carddav-protocol-conformance-dev23)). The mandatory protocol row below was implemented by [0005-3](0005-3-contacts-carddav-protocol-conformance.md). Thunderbird, Apple Contacts and DAVx5 runs are manual and on the [owner checklist](../../docs/owner-checklist.md#client-interoperability); a client-visible gap they find opens new work.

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
| Blocking production release | Qualify remaining mandatory RFC 6352 requirements, including WebDAV Class 3 and ACL, address-object report advertisement, expand-property, mandatory filters and collations, nonstandard vCard properties and parameters, and conditional and protocol error semantics. Class 3 means Class 1 plus the RFC 4918 revisions (RFC 4918 §18.3). It does not require Class 2 locking, so LOCK and UNLOCK are not mandatory. Finish adversarial parser and resource-budget verification and the existing release gates. | Standards test matrix and repeatable cases on both deployment targets. Any item that affects the common-client or controlled-development cases above also gates that earlier milestone. Contacts `1.0.0-dev.23` implements this row in source. See [Protocol conformance increment](0005-3-contacts-carddav-protocol-conformance.md#protocol-conformance-increment). |
| Optional protocol extensions | Additional negotiated formats, collations beyond the required pair, and optional reports on ordinary collections. RFC 6352 recommends vCard 4 and extended MKCOL. Track those interoperability recommendations separately from mandatory WebDAV methods and promote them if a supported client needs them. | Record the implemented and tested scope before advertising any extension. |

References: [RFC 6352 requirements](https://www.rfc-editor.org/rfc/rfc6352.html#section-3), [WebDAV](https://www.rfc-editor.org/rfc/rfc4918.html), [WebDAV ACL](https://www.rfc-editor.org/rfc/rfc3744.html), [sync limits](https://www.rfc-editor.org/rfc/rfc6578.html#section-3.7).
