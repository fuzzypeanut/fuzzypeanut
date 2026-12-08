# Navigation integration in owner-dev

Local main reconciled the approved navigation branch with the native interoperability baseline `1f08a40` at `6588142`. The merged Office manifests retain their existing resource capabilities and migration revisions.

Registry and Shell use the previously qualified navigation runtime sources. The additive Registry migration ran before the new packages were staged. Offline and live admission verified all six prior releases and three owner-signed successors. The database and runtime backups passed archive validation. Isolation verified actual signed Office, Files and Mail activation and the expected Files and Mail bindings. The isolated enrollment UI timed out, so the authenticated first-party verification below used live owner-dev after the exact signed package preflight. The earlier focused signed hierarchy fixture passed in isolation.

| Application | Active signed owner-dev version |
| --- | --- |
| Contacts | 1.0.0-dev.21 |
| Calendar | 1.0.0-dev.12 |
| Mail | 1.0.0-dev.6 |
| Documents | 1.0.0-dev.18 |
| Spreadsheets | 1.0.0-dev.14 |
| Presentations | 1.0.0-dev.11 |
| Files | 1.0.0-dev.5 |

The three Office successors add only signed navigation metadata and version changes. Their images, frontend assets, capabilities, routes and grants are unchanged. Files, Mail and Calendar needed new execution fences at their exact existing candidates because their optional bindings pin provider candidates. They reactivated in dependency order with retained state, fresh exact-fence credentials and existing admissions. Contacts and unrelated organization activations stayed active.

Thirty-three table fingerprints matched immediately after rollout. Persistent PostgreSQL and object storage kept their container and volume identities. Gateway health and loopback bindings remained intact. The authenticated Shell mounted all seven exact application assets, verified permissioned APIs and all ten optional capability bindings, and showed the Files disclosure with independent Office links. The disclosure persisted across reload and opened to the active child on mobile. The temporary browser account was disabled and unlinked, and the original authorization policy was restored. [Browser evidence](owner-dev-results.txt)

Open the loopback workspace with the existing owner sign-in. [Files in owner-dev](https://fp-app.localhost:18443/apps/owner-contacts/org.example.files)

Visual remediation remains on its separate review branch. Production release remains blocked.
