# Contacts Starter

Contacts is a signed native FuzzyPeanut application. The first increment owns a personal address book with contact names, email addresses and telephone numbers. The browse increment adds server-side search across names, emails and phone numbers, both alphabetical directions, and 50-row continuation pages. Its API and PostgreSQL schema are independently versioned.

Contacts supports structured profiles and photos, recently edited sorting, personal and organization-shared address books, groups, labels, bulk actions, CSV/vCard transfer and explicit duplicate merging. Book sharing is available to current Contacts-authorized organization members as viewers or editors. Guided file imports are bounded to 100 contacts per file. vCard export includes only the primary photo. [Migration guide](migration.md) The [recipient lookup contract](contact-suggestions.openapi.json) provides a minimal scoped result for future Mail and Calendar consumers. CardDAV serves WebDAV Class 1 and 3 without locking, with ACL reporting, COPY and MOVE, addressbook-query filters with both required collations, and vCard 3.0 and 4.0 stored as submitted. Unmodeled properties, parameters and groups are preserved. Client interoperability remains open. The private storage key includes both the organization and canonical user.

## Build and verify

From the repository root:

```bash
docker build -f components/contacts-starter/Dockerfile -t fuzzypeanut-contacts:starter .
docker build -f components/contacts-starter/Web.Dockerfile -t fuzzypeanut-contacts-web:starter .
bash components/contacts-starter/tests/run.sh
```

The test uses disposable PostgreSQL, the real Authorization service, synthetic Ed25519 proofs and the Contacts runtime image. It verifies CRUD, optimistic revisions, idempotency, account and organization isolation, the app-owned mutation journal and database persistence after restart. It also seeds 25,000 disposable contacts and measures application requests through TLS and the real Authorization service.

The owner-dev package uses the existing private development publisher under `org.example` and the exact local OCI digest. No application, database or signing key is published. Build a fresh exact artifact for each new development version. The persistent install procedure uses the controlled Compose path, projects the workload credentials for the exact fence and activates only after a successful authenticated readiness check.

Contacts rechecks the Gateway's delegated request through the official Rust Authorization SDK. PostgreSQL credentials are app-scoped. The runtime role has no platform table access and cannot alter the migration schema or delete mutation journal records. The journal records identifiers and request digests rather than contact contents. Contacts and mutation records persist independently of the workload.

[API contract](contacts.openapi.json) · [Owner-dev access](../deploy/owner-dev.md) · [PRD 0005](../../prds/Todo/0005-conformance-plugin.md)

`bash components/contacts-starter/tests/scaffold.sh REVISION` builds backend
and frontend in a temporary source tree containing only the committed
Contacts sources, Rust SDK and shared design system. It uses local
commit-derived image tags suitable for a disposable qualification install.
Use the existing signed bundle and Registry operator workflow for package
verification. [Retained-data maintenance](maintenance/README.md)
