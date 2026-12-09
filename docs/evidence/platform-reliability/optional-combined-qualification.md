# Combined Gateway and Registry qualification

The combined review branch used Gateway PR #7 at `a41892f`, Registry PR #8 at `811d8ad`, and the hosted qualification workflow from PR #3 at `8b795db`. No deployment used persistent owner-dev. Cargo was limited to four jobs.

## Signed Compose

Mail activated before Files, and Files before the Office providers. Signed Chromium exercised Files upload and save-back, Mail attachments, each editable Office export, copy receipt through synthetic TLS SMTP and IMAP, and SHA-256 comparison. It verified no grant to the originals. Individual and group access withdrawal blocked the next transfer chunk without a partial draft attachment. Cross-organization reads withheld metadata. Read-only database checks confirmed two authorized Mail queue records, successful Files upload events and actor-attributed Office events in the platform Audit ledger.

## Schema and rollback boundaries

Registry migration 0025 applied twice after the previous Registry migrator created schema 0024. Migration preserved existing organization data. The previous Registry binary could still read install intents and access the legacy optional view. On binary rollback, consumers installed with the new intents can temporarily lose optional discovery until the newer Registry runs again. Required bindings, route authorization, fences, and data remain usable. Apply 0025 before the new runtime and retain the additive schema during binary recovery.

Files migration 0004 applied twice after the previous Files binary staged a partial upload on 0003. The new binary finished the existing upload and produced one file and receipt. The prior Files binary could read the file and bytes on schema 0004. Forward recovery returned the same node and receipt without a duplicate. Pause affected retries while running the old binary, which cannot return the receipt. Restore the new binary before retrying unresolved operation IDs. This rehearsal rolled the binaries back without invoking older migration commands.

Combined Gateway and Registry TLS conformance passed durable write ambiguity, authorization loss before and after dispatch, concurrent acceptance, route authority, tenant isolation, signed package admission, incompatible provider handling and independent-fence checks.

## Restricted K3s

Five signed first-party workloads ran in the Restricted connected namespace. The controller could neither read nor create Secrets nor change NetworkPolicies. Mail and Files activated before their optional providers and the authenticated Helm Shell resolved all seven expected bindings. A signed Documents mutation delivered one actor-attributed record to platform Audit. The fixture points to isolated Compose authorities and synthetic mail and storage services. The K3s leg covered activation, authenticated routing and write Audit. The full attachment and mailbox round trips ran on Compose.

The initial K3s fixture certificate for Audit covered its Compose hostname only. The write stayed durably queued. The repeat added the fixture's Kubernetes DNS name to the signed certificate and passed delivery with TLS hostname verification and the same Restricted admission policy.

The live Registry binary rollback preserved four Files resource IDs and authorized routing on schema 0025. The prior Catalog showed zero optional resource edges for these provider-late intents. Reinstating the candidate restored all seven edges with unchanged IDs. An installer can preserve data and runtime fences across this rollback, but should report optional capabilities unavailable until recovery.

## Hosted qualification

The PR #3 hosted frontend and affected service suites passed. The initial hosted signed run admitted all five packages, then failed Docker exact-image lookup at activation. The hosted build emitted an attested image index, while the controller expects the selected single-platform manifest digest to be available to the local Engine. The qualification-only retry disabled default BuildKit attestations for the locally loaded fixture images and passed the digest lookup probe and full signed Compose suite. Release provenance and controller enforcement were unchanged.

The hosted Restricted admission probe also passed after waiting for node registration and the namespace ServiceAccount. The separate local signed Restricted K3s coverage above includes running applications and Audit. The initial hosted Contacts performance suite exceeded its p95 threshold after its functional tests passed; that unrelated performance gate is outside these reliability changes.

[Combined qualification PR](https://github.com/fuzzypeanut/fuzzypeanut/pull/20) · [Passing hosted run](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48318095783) · [Initial hosted run](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48312925454) · [Installer coordination](https://github.com/fuzzypeanut/fuzzypeanut/pull/4#issuecomment-7552985908)

[Selected local test results](optional-combined-results.txt)
