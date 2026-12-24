# Files cross-application capabilities 1.0.0

Status: **authoritative contract.** Owner directive 2026-12-07: proceed with the reviewed proposal. Files implements its provider and consumer parts on `prd/files-native`. Mail, Documents, Spreadsheets and Presentations implement their parts in their own increments against the artifacts below. Production release remains blocked.

Nothing here changes the platform manifest schema, the Registry, the Gateway or Authorization. Every capability is an optional binding in the existing manifest model. Browser modules call it through the Shell Gateway with the member's own session, after a deliberate member action. Each application stays fully usable when its counterparts are not installed.

## Authoritative artifacts

| Capability | Version | Provider (route) | Consumers | Authoritative OpenAPI |
| --- | --- | --- | --- | --- |
| `org.example.files.resources` | 1.0.0 | Files (`workspace`) | Mail, Documents, Spreadsheets, Presentations (optional) | [`components/files/files-resources.openapi.json`](https://github.com/fuzzypeanut/files/blob/main/files-resources.openapi.json) |
| `org.example.documents.resources` | 1.0.0 | Documents (`personal`) | Files, Mail (optional) | [`contracts/capabilities/office-resources.openapi.json`](../../contracts/capabilities/office-resources.openapi.json) |
| `org.example.spreadsheets.resources` | 1.0.0 | Spreadsheets (`personal`) | Files, Mail (optional) | same document |
| `org.example.presentations.resources` | 1.0.0 | Presentations (`personal`) | Files, Mail (optional) | same document |

Each package stages a byte-identical copy of the artifact in its own component directory as the manifest `contract`. It does not import another component, as with Mail's copy of the Contacts lookup contract. Files' copy is `components/files/office-resources.openapi.json`. Its test suite fails if that copy differs from the authoritative document.

Manifest declarations:

```jsonc
// Provider (Documents shown; Spreadsheets and Presentations change only the id)
"provided": [{"id": "org.example.documents.resources", "version": "1.0.0", "route": "personal",
              "contract": {"path": "/office-resources.openapi.json", "digest": "<sha256 of the shared document>"}}]
// Consumer (Files declares all three; Mail declares the Files capability)
"consumed": [{"id": "org.example.documents.resources", "range": ">=1.0.0 <2.0.0", "optional": true,
              "contract": {"path": "/office-resources.openapi.json", "digest": "<same digest>"}}]
```

## Multiple providers: verified

The binding supports **one provider per capability identifier per consumer**:

- `resolve_capabilities` (`components/registry/src/catalog.rs`) stores bindings in a map keyed by capability identifier. It refuses the intent with `CAPABILITY_AMBIGUOUS` when two active providers offer the same identifier in range.
- The browser catalog (`registry_browser_optional_routes`) and `subscribeOptionalCapabilities` expose that same one-to-one map.

A shared identifier such as `org.example.office.resources` would therefore make Files uninstallable as soon as two Office applications were active. Each Office application instead provides its own identifier, all implementing the one common interface. No platform change is needed.

## Common rules

- **References.** A reference is `{"provider", "organization", "id", "revision"}` (schema `Reference`, identical in both artifacts). It is not a bearer token. Resolving it always requires the member's current access through the owning provider. Consumers store references and resolve them when displaying; they never cache names, titles or content.
- **Authorization.** Each call is authorized by the provider's route permission for the signed-in member. The provider then re-resolves the member's access to the specific resource under its own rules before every response:
  - Files: owner, individual grant, or current group grant on the entry or a folder above it.
  - Office applications: their own sharing.

  Withdrawn access fails the next request with `404 NOT_FOUND`, including the next chunk of a transfer in progress. A consumer never gains broader access than the member has. A Files folder shared with someone does not give them access to an Office resource linked inside it.
- **Data ownership.** Every application keeps its own data. Files never stores, caches or indexes Office content. Office applications never read Files' database. Mail stores its own immutable attachment copy.
- **Transfers.** All bytes move through the member's browser:
  - **Uploads:** begin, then `PUT` raw chunks of at most 4,128,768 bytes at sequential offsets with a per-chunk SHA-256, then complete.
  - **Resume:** `GET` the transfer, then continue from `received`. A repeated identical chunk is acknowledged.
  - **Downloads:** verified base64 JSON chunks `{seq, chunks, size, data}`.

  This is the shape Files already qualified. There are no workload-to-workload credentials, public links or background copies, and the Gateway request limit is unchanged.
- **Bounds.**
  - Files: 1 TiB per file, quota on the folder owner, 64 unfinished uploads per member, archives of at most 10,000 entries and 2 GiB that expire after 1 hour.
  - Office: per-format `maxBytes` (at most 1 GiB) declared in `/resources/formats`; at most 8 unfinished imports and 8 live exports per member; imports expire after 24 hours and exports after 1 hour.
  - Consumers enforce their own limits, such as Mail's attachment limit, before moving any bytes.
- **Audit.** Each provider audits its own operations with identifiers only.

## Flows

### 1. Unified Office resource discovery (Files consumer)

When at least one `*.resources` Office capability is bound, Files shows an **Office** view. It lists `GET /resources` from each bound provider as separate groups (Documents, Spreadsheets, Presentations), with the provider's titles, kinds, update times and access. Each provider pages independently. Files does not merge, store or index the results. The view disappears when no provider is bound, and a provider that fails is shown as unavailable while the others still render.

### 2. Native Office references within Files folders (Files provider)

`POST /links {parent, name, target}` adds a **link** entry to a folder the member can edit.

- **Storage:** Files stores only the target reference and a display name. Links have no content, use no quota, are omitted from archives and are `NOT_FOUND` for content reads.
- **Behavior:** they move, copy, trash, restore and share like other entries.
- **Display:** Files resolves each link through the target provider (`GET /resources/resolve`) to show the current title. A link whose target is unbound, deleted or unreadable shows as "Not available" without disclosing the title, and it can still be removed.

### 3. Creating Documents, Spreadsheets and Presentations from Files (Files consumer)

The **New** menu offers "Document", "Spreadsheet" and "Presentation" for each bound provider. The creation sequence:

1. `POST /resources {title}` on the provider, with an `Idempotency-Key`.
2. `POST /links` in the current folder.
3. Navigate to the resource (flow 4).

If step 2 fails (for example, the folder became read-only), the resource still exists in the provider, and Files says so and opens it.

### 4. Authorized resource resolution and navigation

- **Office resources:** a consumer opens one at `/apps/{organization}/{provider}{open}`, using the `open` path the provider returned. The Shell authorizes the member and mounts the provider normally, and the provider loads its own state and enforces its own access.
- **Files entries:** Files resolves them with `GET /resources/resolve?id=&revision=`. Consumers open a Files entry at `/apps/{organization}/org.example.files/folder/{id}` for folders, or `/folder/{parent}` for files (the Files deep link). Root-level files use `/apps/{organization}/org.example.files`.

### 5. Attaching Files resources to Mail (Mail consumer, Mail-owned)

Mail's compose offers "Attach from Files" only while `org.example.files.resources` is bound. The flow:

1. The member picks files with `GET /resources` and `/resources/search`.
2. Mail checks each file's `size` against its attachment limit before reading.
3. Mail reads `GET /content/chunk` from Files and writes the bytes into its existing draft attachment endpoints (`POST /draft/attachments`, `PUT /draft/attachment`).

Mail keeps its own copy, because a sent message is immutable. Files is unchanged. A `404` mid-transfer discards the partial attachment (`DELETE /draft/attachment`).

Where an Office provider is bound, Compose can also attach an exported copy of a Documents, Spreadsheets or Presentations resource, or of a Files link to one. Mail calls `POST /exports` and `GET /export/chunk` on the provider and checks the provider's whole-file SHA-256 incrementally. Mail declares the three Office identifiers as optional consumed capabilities with the same common contract. This adds a consumer only; the artifacts are unchanged.

### 6. Saving Mail attachments into Files (Mail consumer, Mail-owned)

Mail's reader offers "Save to Files" while the capability is bound. The flow:

1. The member picks a folder whose `access` is `owner` or `editor` (or `root`).
2. Mail reads its own `GET /attachment` chunks.
3. Mail uploads them into Files with `POST /uploads {parent, name, size, source: {"provider": "org.example.mail", "label": "Mail attachment"}}`, then `PUT /upload` and `POST /upload/complete`.

Files charges quota to the folder owner, numbers the name on conflict, and stores and shows the `source` label for display only. `507 QUOTA_EXCEEDED` is shown to the member, and nothing partial is committed.

### 7. Office import and export through Files

- **Import (Files consumer):** for a file whose extension and content type match a provider's import format, Files offers "Open as Document/Spreadsheet/Presentation". It begins `POST /imports` on the provider, reads verified chunks from its own content API, writes them with `PUT /import`, and completes with `POST /import/complete`. It then adds a link beside the source file and opens the new resource. `IMPORT_FAILED` leaves nothing behind.
- **Export (Files consumer):** in the Office view, "Save a copy to Files" starts `POST /exports {id, contentType}`. Files then reads `GET /export/chunk`, checks the provider's `sha256`, and uploads into the chosen folder with `source: {"provider": "<office plugin>", "label": "Exported from <Application>"}`.
- **Providers:** Office providers choose and qualify their formats (for example `.docx`/`.odt`, `.xlsx`/`.ods`/`.csv`, `.pptx`/`.odp`). An empty format list hides the actions.

### 8. Bounded, resumable content transfers

These rules apply to every upload-style operation (Files `/uploads`, Office `/imports`) and every chunked read (Files content and archive chunks, Office export chunks), as specified under Common rules. Consumers persist the transfer identifier for the duration of the page and resume from `received` after a network failure. They cancel (`DELETE`) on member cancellation, and abandoned transfers expire.

### 9. Authorized search across shared resources (Files provider)

`GET /resources/search` and Files' own `/search` return entries the member owns plus entries shared with them, individually or through a current group, including entries anywhere inside a shared folder. Access is resolved per result. `location` shows the containing folder as the member sees it, or "Shared with me" at a shared root, never folders above the topmost share. Office titles are searched by each provider (`GET /resources?q=`) within its own authorization. Files' search view shows them as separate groups and never indexes them.

## Failure handling

- **Capability unbound or provider unavailable:** the action is hidden, or shown disabled with an explanation, and the consumer's own features keep working.
- **Access withdrawn during a picker session or between chunks:** the next call returns `404`. The consumer discards partial data and commits nothing.
- **Quota, size and format refusals:** `507 QUOTA_EXCEEDED`, `413 TOO_LARGE` and `415 UNSUPPORTED_FORMAT` are returned before content moves, and shown to the member.

## Out of scope

- Public or anonymous links.
- Cross-organization sharing.
- Server-to-server copies.
- Background synchronization.
- Embedding another application's UI inside Files.
- Indexing Office content in Files.
- A generic search service.
- Gateway or manifest schema changes.

## Responsibilities and acceptance

| ID | Owner | Acceptance |
| --- | --- | --- |
| C-1 | Files | `/resources`, `/resources/search` and `/resources/resolve` match the artifact, re-check access on every call, and return `404` after an individual or group grant is withdrawn. |
| C-2 | Files | Search returns owned and shared entries (including inside shared folders) and never entries the member cannot read. `location` stops at the topmost share. |
| C-3 | Files | `POST /links` creates a link without content or quota. Links move, copy, trash and restore, are omitted from archives, and are `NOT_FOUND` for content reads. Viewers cannot create links. |
| C-4 | Files | `source` is validated (at most 128 characters, plugin identifier), stored, returned and displayed. Quota and conflict numbering apply on import. |
| C-5 | Files | The manifest provides `org.example.files.resources` and optionally consumes the three Office identifiers with byte-identical contract copies. Files still installs and works with none bound. |
| C-6 | Files | The Office view, New Document/Spreadsheet/Presentation, Open as…, Save a copy to Files and link resolution work against the common interface. They are hidden when unbound, and an unavailable provider is reported without breaking the page. Verified with clearly identified test fixtures until real providers exist. |
| C-7 | Mail | Attach from Files and Save to Files through the synthetic mail server: unbound behavior, size limits, withdrawal mid-transfer. **Implemented on `prd/mail-native` and verified on isolated signed Compose; Restricted K3s open.** |
| C-8 | Documents, Spreadsheets, Presentations | Provide the application-specific identifier with the common artifact, with list, search, resolve, create, formats, import and export under each application's own sharing. Open through the Shell. Qualified in each application's increment. |
| C-9 | All | Signed qualification on Compose and Restricted K3s with the applications in one organization, at integration. |

## Documents and Spreadsheets provider qualification

This work starts at main `aaf12b9`. Files' actual consumer at `3f2e9fa` is an unmerged qualification dependency. Only the two provider identifiers are in scope for this worktree.

| Gate | Acceptance |
| --- | --- |
| C-8 discovery and open | Files finds owned and currently shared native documents and workbooks, follows stable provider paths and shows unavailable when provider access ends. Tenant mismatch, arbitrary references and connected-device proofs cannot grant access. |
| C-8 creation and metadata | Files creates editable resources through the normal providers. Retrying an identical request produces the same resource. Initial revisions and attributed Audit survive reopening. |
| C-8 transfers | Native editable formats are advertised only where qualified. Verify checksum and aligned chunks, resume and cancellation, expiry, size limits, import idempotency, and export denial after grant withdrawal. Explicitly reject portions of native interchange that would silently lose unsupported data. Existing editor Office-format actions stay available separately. |
| C-9 Compose | Use signed providers and the actual signed Files consumer in one disposable organization. Exercise reference, create, import and export workflows through authenticated Chromium. Restricted K3s parity remains tracked separately. |

Documents and Spreadsheets passed the C-8 provider operations and signed Compose verification with the actual Files consumer. The title-derived alias disclosure and Files link-content status discrepancy remain Files-side integration gaps. Restricted K3s and production qualification stay open. [Evidence](../../docs/evidence/office-files-providers/README.md)

## Coordinated integration follow-ups

| Requirement | Remaining qualification |
| --- | --- |
| Optional capability rebinding | Rebind active consumers after provider installation, upgrade or withdrawal without interrupting unrelated capabilities or workloads. Verify the new binding and fail closed for a withdrawn provider. See [optional capability rebinding](optional-capability-rebinding.md). |
| Gateway completion reporting | Investigate a Gateway failure response after a committed application write as a dedicated reliability task. Correlate request IDs across the upstream commit, Gateway reauthorization and response delivery. Verify that a consumer can determine the outcome and retry safely while preserving withdrawal enforcement. See [Mail delivery evidence](https://github.com/fuzzypeanut/mail/blob/main/VERIFICATION.md). |
| Standard Office capability exports | Advertise DOCX, XLSX, PPTX and PDF on the applicable providers after each format passes fidelity, permissions, bounded transfer and interoperability checks. Keep the existing editor export actions and supported native formats available. |
| Resumption after browser reload | Preserve enough scoped client state to resume from the verified server offset after reload. Recheck identity, organization and resource authorization before continuing. Clear unusable or expired state and verify no duplicate writes. |
| Workload credentials | Automate execution-bound workload credential provisioning and rotation on Compose and Restricted K3s. Retain the development fixture limitation until both targets are qualified. |
| Accessibility and performance | Complete manual assistive-technology qualification and representative sustained search, transfer and collaboration measurements across the combined workflows. Preserve application and production release gates. |
