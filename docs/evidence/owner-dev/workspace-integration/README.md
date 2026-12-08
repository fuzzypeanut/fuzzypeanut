# Owner-dev workspace integration

## Completed

- Created a restricted, complete PostgreSQL logical dump and private configuration archive under the installation's ignored `backups/` directory. The dump completed and the compressed configuration archive passed its integrity check.
- Copied the running PostgreSQL configuration byte-for-byte into the installation's private `postgres-config/`. One container replacement changed the bind sources. The PostgreSQL system identifier and named volume were preserved. Both a repeated PostgreSQL-only Compose up and the canonical owner-dev start kept the replacement container in place.
- Synchronized Office with approved Mail integration `252b0c8` at `2549310` and integrated the accepted Documents library correction `e6c3680` into local main. The signed Documents `1.0.0-dev.12` uses the existing Documents backend and database. Candidate `sha256:5e5faee44d20d86d834e64fb9e9bd19648b0cf8020118b429f94db5ac8f2abd4` passed Registry verification. The previous workload retired through retained uninstall.
- Rebuilt the Shell with distinct Contacts, Calendar, Mail and Documents icons. With one temporary authenticated Chromium session, each existing organization mounted its signed app and returned HTTP 200 from its API. Calendar, Documents and Mail requests using the Contacts organization were denied. Documents creation, editing, reload and deletion passed. The test account was disabled and unlinked and its temporary policy and credential files were removed.
- Both Shell authentication endpoints answered over the trusted development HTTPS origins. Published ports remain on loopback. The test did not attach any real email account.

[Documents dark desktop](owner-dev-documents-dark.png) · [Documents light desktop](owner-dev-documents-light.png)

## Contacts recovery and remaining integration

An ordinary new approval advances the organization generation. Reconciling a workload on an older generation is denied. A proposed Registry change was rejected by automatic approval review and was not applied. The operator instead attempted the supported sequence of retaining Contacts data, then approving the full application set before preparing any new installation fence.

Contacts `1.0.0-dev.19` retired with retained data. Its old signed manifest declares the TypeScript SDK range `>=1.0.0 <2.0.0`, which the current Registry rejects with `SDK_INCOMPATIBLE`. The existing Contacts database still contains its address books and contacts. Original organization identifiers and databases were kept, and the Contacts authorization policy was restored to its previous grants. The review also rejected a metadata-only signed recovery release without explicit authorization. Contacts is temporarily unavailable. Its pre-existing mounted-runtime smoke preceded this blocker.

Recovery requires an approved signed Contacts package carrying the current, verified SDK declarations. Preflight every candidate before another lifecycle change. Then approve all four releases before creating intents under the final generation. Activate Contacts first so consumers can resolve the recipient lookup, and verify all four reconciliations before declaring the workspace ready. Calendar Increment 2 has no attendee Contacts autocomplete. Verify Mail lookup in the shared organization. Unified browser navigation, Contacts and Calendar writes and Mail delivery remain open. Existing application records remain in their original organizations pending supported transfer where available.

## Recovery and completed unified rollout

The owner explicitly approved a metadata-only Contacts recovery. The publisher signed Contacts `1.0.0-dev.20` as candidate `sha256:391c552573acdf530e0c03440f7e96361db42d2520a6418ac2912d651f7e0b47`. Comparing normalized manifests showed changes only to the release version, SDK declarations and signature. The Registry staged and verified the package normally, including the unchanged image, frontend and API contract. No application code changed.

All four signed candidates were preflighted and approved in `owner-contacts` before preparing any intent. Contacts was activated first against the retained database. Calendar `1.0.0-dev.3`, Documents `1.0.0-dev.12` and Mail `1.0.0-dev.2` followed at the final generation. Mail's intent bound `org.example.contacts.lookup` version `1.0.0` to the active Contacts release. Calendar Increment 2 has no attendee autocomplete implementation. No Calendar-to-Mail delivery contract was added.

The canonical owner has route grants for all four apps. One interactive Chromium sign-in with a temporary native account scoped to the primary organization verified distinct icons and navigation across all four, contact and event creation and retrieval after reload, Documents create/edit/reload with the corrected library, and authorized Mail recipient suggestions from the created Contact. The browser rejected cross-organization requests to all four apps. The temporary native accounts were disabled and unlinked after the checks, and scoped test grants and credential files were removed.

Mail connected over approved TLS IMAP and SMTP to the loopback installation's private synthetic mail service. The browser confirmed the submission and the synchronized Sent copy. A separate TLS IMAP check found the message in Bob's Inbox. The unified and original Mail deployments use distinct application-owned logical databases and roles on the same PostgreSQL service. This keeps their background job queues and credential keys separately scoped. The legacy Mail database was retained.

A fresh canonical `start` reconciled all four unified workloads and the original workloads. The PostgreSQL container, named volume and system identifier were preserved, and both HTTPS Shell health checks passed. A row comparison with the pre-change backup found all 23 address books, three contacts, 20 connected-device credentials, 58 existing local credential rows, one Calendar event and 40 Documents with 64 revision rows intact. The original separate organizations remain available. Calendar and Documents content remains in its original organization pending supported transfer and owner acceptance.

[Contacts](unified-contacts-light.png) · [Calendar](unified-calendar-light.png) · [Documents light](unified-documents-light.png) · [Documents dark](unified-documents-dark.png) · [Mail](unified-mail-dark.png)
