# PRD 0048 — Files increment 4: interoperability

Status: **In progress.** WebDAV and desktop synchronization are implemented in increment 1 (branch `prd/0048-1-webdav`). External storage providers wait for an owner decision (below). Increment 4 of the [Files PRD](../Done/0013-files-native.md), which holds the shared context, storage decision and transfer design.

## Scope

WebDAV, desktop synchronization and external storage providers. These reuse the scoped connected-device credential and operator-approved configuration mechanisms where appropriate.

## Increment 1 — WebDAV and desktop synchronization

### Design

- **Same path as CardDAV and CalDAV.** The [DAV capability](../../contracts/capabilities/dav-v1.md) gains a third protocol, `webdav`. Files declares `org.fuzzypeanut.files.webdav` on its `workspace` route. The Gateway serves `/dav/webdav/` and resolves the provider through the Registry (handoff 1.14), names no plugin, and forwards to `P/dav/<suffix>`. A device presents a connected-device credential (HTTP Basic). Identity binds the delegated proof to the resolved route and to protocol `webdav`. No new authentication path is added.
- **Issuing.** Files shows **Connected devices** and issues a credential after fresh password and authenticator verification, as Contacts and Calendar do. A WebDAV credential's only scope is `personal`, the member's own files (**My files**). Files answers the scope check at `POST P/device-scope`.
- **What a device sees.** The member's My files tree: folders and files, never trash, Office links or items other members shared. Shared-with-me items stay in the web application in this increment. They have no stable place in a single path namespace, because a shared item's name can collide with the member's own.
- **Authorization per request, as in the web application.** Every DAV request carries a fresh delegated proof, which Files verifies with Authorization before it reads or writes anything. Files' JSON API refuses device proofs, and the DAV endpoint refuses proofs that are not WebDAV device proofs. A revoked credential, a disabled account or withdrawn Files access refuses the next request. A transfer already streaming when access is withdrawn is not cut off mid-stream; the browser's chunked transfers stop at their next 4 MiB chunk. That difference is accepted for this increment.
- **Files semantics, not file-system semantics.** DELETE moves the item to the trash, where the web application can restore it. PUT over an existing file adds a revision. MOVE and COPY use the same checks as the web application: names, cycles, quota and the owner's space. A COPY is a server-side copy of the stored content.
- **Transfers.** The Gateway streams WebDAV request and response bodies in both directions. It does not buffer them, so the 4 MiB request limit for the browser API does not apply. Files cuts a PUT body into the same verified 4,128,768-byte chunks as browser uploads and reserves quota chunk by chunk. An upload over quota stops with `507 Insufficient Storage` and leaves nothing behind. An interrupted PUT is cancelled, and its partial content is removed by the existing reconciler. A Content-Length larger than the remaining quota is refused before any content is stored. GET streams verified chunks with single-range support.
- **Locking.** LOCK and UNLOCK are answered, and `DAV: 1, 2` is advertised, because Finder and Windows Explorer mount read-only without them. A lock does not exclude other writers. Concurrent overwrites are kept as revisions. This is stated in the contract rather than implied.
- **Library choice.** `dav-server` 0.12 (Apache-2.0) was evaluated. Its file-system abstraction deletes a collection member by member and copies a collection file by file. That would scatter one deletion across many trash entries, and it would bypass Files' atomic copy and quota reservation. The WebDAV layer is therefore a narrow handler over Files' existing operations. It uses `quick-xml`, as the Contacts and Calendar DAV handlers do.
- **Desktop synchronization** uses standard WebDAV clients. No sync client is built. CI uses rclone. Finder, Windows Explorer and GNOME Files are manual owner gates.

### Acceptance criteria

| ID | Criterion (measurable) | Verification |
| --- | --- | --- |
| W-1 | `OPTIONS` on any DAV path returns `DAV: 1, 2` and an `Allow` header listing exactly OPTIONS, PROPFIND, PROPPATCH, GET, HEAD, PUT, DELETE, MKCOL, COPY, MOVE, LOCK and UNLOCK. | Service `webdav` |
| W-2 | `PROPFIND` with Depth 0 and 1 returns `207` with `resourcetype`, `displayname`, `getcontentlength`, `getcontenttype`, `getetag`, `getlastmodified`, `creationdate`, `supportedlock` and `lockdiscovery`. Hrefs are percent-encoded under `/dav/webdav/`, and collections end in `/`. Unknown requested properties are listed under `404`. `propname` returns names only. `quota-used-bytes` and `quota-available-bytes` (RFC 4331) match `/usage`. Depth infinity, or no Depth header, returns `403` with `propfind-finite-depth`. A missing path returns `404`. | Service `webdav` |
| W-3 | `MKCOL` creates a folder (`201`). It returns `405` when the name exists, `409` when the parent is missing and `415` when a body is sent. Names with spaces, non-ASCII characters and percent signs round-trip, and invalid names (`..`, `\`) are refused. | Service `webdav` |
| W-4 | `PUT` of a new file returns `201`. The content then reads back through `GET` and the JSON content API with an identical SHA-256, including a multi-chunk file (≥ 3 chunks) sent with chunked transfer encoding and no Content-Length. `PUT` over an existing file returns `204` and adds a revision that the revisions API lists; the previous revision stays readable. `If-None-Match: *` on an existing file returns `412`. | Service `webdav` |
| W-5 | `GET` and `HEAD` return the length, `ETag` (equal to the PROPFIND `getetag`) and `Last-Modified`. A single `Range` returns `206` with the exact bytes, including across a chunk boundary. `GET` on a collection returns `405`. | Service `webdav` |
| W-6 | `DELETE` moves a file or folder subtree to the trash as **one** trash entry, which the web API restores. Deleting the root returns `403`. | Service `webdav` |
| W-7 | `MOVE` renames and moves files and folders (`201`, or `204` when it overwrites with `Overwrite: T`; the overwritten item goes to the trash). `Overwrite: F` onto an existing item returns `412`. A folder moved into itself returns `409`. A Destination outside `/dav/webdav/` returns `502`. | Service `webdav`; Gateway unit tests |
| W-8 | `COPY` of a file and of a folder tree (Depth infinity) creates an independent copy with identical content digests and charges the quota. Depth 0 on a folder returns `403`. | Service `webdav` |
| W-9 | `LOCK` returns `200` with an `opaquelocktoken` in `Lock-Token` and `lockdiscovery`. `LOCK` on an unmapped name creates an empty file (`201`). A refresh echoes the token. `UNLOCK` returns `204`. `PROPPATCH` returns `207` with `403` for each property. | Service `webdav` |
| W-10 | Quota: a `PUT` that would exceed the member's quota returns `507`. No file, reservation or stored object is left, whether or not a Content-Length was declared. | Service `webdav_quota` |
| W-11 | Isolation and authorization: no credential, a browser (non-device) proof on the DAV endpoint, a CardDAV device proof, a device proof on the JSON API, another member's or organization's paths, and withdrawn Files access (on the next request) are each refused. Another member's items are never listed, and items shared with the member are not exposed. | Service `webdav`, `webdav_withdrawn` |
| W-12 | Every change writes content-free audit records with the same actions as the web application (`folder.create`, `file.upload`, `file.revise`, `node.move`, `node.rename`, `node.copy`, `node.trash`, `file.download`). | Service (audit shape check in `run.sh`) |
| W-13 | Gateway: `/dav/webdav/` is served only when `FP_WEBDAV_ENABLED=1`, and the provider comes from the Registry with no plugin ID configured. Each path segment must be canonical percent-encoding of a valid name, so dot segments, encoded `/`, empty segments, controls and queries are refused. Only the listed methods and headers are forwarded, and bodies stream in both directions. | Gateway unit tests |
| W-14 | Identity issues, lists, uses and revokes credentials with protocol `webdav`, kept separate from CardDAV and CalDAV credentials. | Identity unit tests; complete-suite `webdav` phase |
| W-15 | The signed Files manifest provides `org.fuzzypeanut.files.webdav` 1.0.0 on the `workspace` route. | `tests/manifest.sh` |
| D-1 | Desktop sync with rclone (CI): copy a local tree (nested folders, names with spaces and non-ASCII characters, an empty file and a multi-chunk file) to Files. `rclone check --download` then reports no differences. After a local edit, a deletion and a new file, `rclone sync` leaves Files matching the local tree, the edited file has two revisions, and the deleted file is in the trash. A second, empty local directory synchronized down matches byte for byte. | `tools/installer/tests/webdav-sync.sh` between the complete-suite `webdav` and `webdav_revoke` phases, through the installed Gateway with a real connected-device credential. Device proofs live at most 5 seconds, so rclone runs only against the installed stack. |
| D-2 | In the complete suite, Files' Connected devices issues a WebDAV credential after fresh verification, shown once. Revocation in Files makes the device's next WebDAV request fail with `401`. | Complete-suite `webdav` and `webdav_revoke` phases |
| D-3 | Real desktop clients — Windows Explorer, macOS Finder and GNOME Files — mount, browse, upload, rename and delete. | Manual owner gate ([owner checklist](../../docs/owner-checklist.md)) |

### Traceability

| ID | Implementation | Test |
| --- | --- | --- |
| W-1 to W-12 | `components/files/src/dav.rs`, refactored shared operations in `nodes.rs` and `transfer.rs`, migration `0006` | `components/files/tests/files.py` phases `webdav`, `webdav_quota`, `webdav_withdrawn`; CI job `service (files)` |
| W-13 | `components/gateway/src/carddav.rs` (DAV forwarding, now three protocols) | `cargo test` in CI job `unit (gateway)` |
| W-14 | `components/identity/src/devices.rs`, migration `0023` | `unit (identity)`; installer `clean-install` |
| W-15 | `components/files/package.py` | `components/files/tests/manifest.sh`; CI job `frontend (files)` |
| D-1, D-2 | `components/files/web/Devices.svelte`; `tools/installer/tests/suite-browser.mjs` phases `webdav` and `webdav_revoke`; `tools/installer/tests/webdav-sync.sh` (rclone), run by `qualify.sh` and `helm.sh` | Installer workflow `clean-install` (Compose) and `helm` (Restricted K3s), AMD64 and ARM64 |
| D-3 | — | [Owner checklist](../../docs/owner-checklist.md) |

## Increment 2 — External storage providers (owner decision required)

Mounting a member's external storage (another S3 bucket, an SMB share, a cloud drive such as Google Drive, OneDrive or Dropbox) inside Files is a new kind of outbound access. Files' only egress today is the operator-approved `files-object-storage` profile. The questions are who may add a destination, where its credential lives and which network policy admits it. The options:

| Option | What it means | Assessment |
| --- | --- | --- |
| A. Operator-approved external S3 or WebDAV mounts | An operator approves a named destination with the existing secret-reference and egress-profile delivery. The organization's administrator then exposes it to chosen members or groups as a folder. Files reads and writes it through `object_store` (S3) or a WebDAV client. | Reuses the existing operator-approved mechanism. No member-supplied URLs (no SSRF surface) and no OAuth applications. Covers NAS, a second bucket and any WebDAV server, including Nextcloud. **Recommended.** |
| B. Member-added WebDAV or S3 with member credentials | Members enter a URL and credentials themselves. | Needs a new SSRF-hardened outbound policy, per-member credential storage and key custody. These are significant security prerequisites for a household benefit. |
| C. Consumer cloud drives (Google Drive, OneDrive, Dropbox) | OAuth connections per member. | Each provider needs an OAuth application registration and an outbound allowance, and is a vendor-specific adapter (ADR 009). It also conflicts with SPECIFICATION's "no mandatory SaaS". Defer until requested. |
| D. Defer entirely | The NAS case is already met by versitygw's POSIX backend (PRD 0047 R3), and WebDAV gives desktop access. | Lowest cost. |

**Recommendation:** A, limited to S3-compatible destinations first. Defer B and C. Nothing in increment 2 is implemented until the owner decides.

Done when: increment 1 is CI-verified and increment 2 is either implemented after the owner's decision or explicitly withdrawn by the owner.
