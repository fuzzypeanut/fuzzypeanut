# Suite visual rollout in owner-dev

The approved visual branch at `6bf6fcf` was integrated into local main at `f491aff` on top of `f7b00fe`. The release preserves the Files hierarchy, Office resource contracts, Mail attachments and scheduling, recipient discovery, and the Public Styling SDK.

| Application | Signed version |
| --- | --- |
| Contacts | 1.0.0-dev.21 |
| Calendar | 1.0.0-dev.13 |
| Mail | 1.0.0-dev.7 |
| Documents | 1.0.0-dev.19 |
| Spreadsheets | 1.0.0-dev.15 |
| Presentations | 1.0.0-dev.12 |
| Files | 1.0.0-dev.6 |

Contacts retained its application package and received the updated shared Shell styles. For the six new packages, comparison against the active manifests confirmed the same backend images, migration targets, capabilities, routes, navigation, publisher and approvals. The only package changes were the frontend entry asset, version and signature. Existing persistent schemas required no migration for this rollout.

## Isolated verification

- The pinned Shell and Calendar frontend checks, Calendar storage and service suites, and the signed package checks ran before owner-dev activation. Calendar service checks covered authorization, tenant isolation, persistence, and Audit. Office unit checks passed 50 Documents, 313 Spreadsheets, and 41 Presentations tests. The independent-client generation test skipped without a fixture directory. Existing Shell and Spreadsheets warnings remain. [Component results](component-results.txt)
- The exact owner-signed packages mounted through authenticated Chromium in Compose. All seven application APIs responded to authorized requests, both themes applied through the Shell, the Office children kept their parent, and all ten optional capability bindings were present. [Signed browser results](isolated-browser.log) · [Manifest results](manifest-results.txt)
- Two authenticated synthetic accounts verified real native invitations and both RSVP transitions. The recipient saw two pending invitations, then one after accepting the first, then none after declining the second. The responses survived reload and restoration of the previous signed Calendar release. [Pending badge](pending-invitations.png) · [Populated inbox](populated-inbox.png)
- The approved authenticated before-and-after gallery covers desktop, tablet and mobile in both themes. [Calendar visual review](../calendar-workspace-review/index.html) · [Suite visual review](../suite-visual-review/index.html)

## Persistent verification

Before retirement, PostgreSQL and the workload configuration were backed up and the archives validated. The prior and replacement signed packages were admitted before activation changed. Six workloads were refreshed in capability dependency order with retained data, exact-fence credentials, and the original grants. The existing Shell was kept available as a rollback image. Contacts and other organization activations were preserved.

The authenticated owner-dev workspace opened all seven signed applications and checked their exact asset digests, live API access, theme changes, all ten capability bindings, and hierarchy navigation. The synthetic browser account was disabled and unlinked and its temporary organization grants were removed. Preflight and post-rollout snapshots matched for the PostgreSQL system and volume identity, object-storage container and volume, loopback bindings, and unrelated activations. Thirty-three application-data, grant, and existing credential fingerprints matched. [Owner-dev browser results](owner-browser.log)

Open [Calendar in owner-dev](https://fp-app.localhost:18443/apps/owner-contacts/org.example.calendar) using the existing account. This is controlled-development qualification. Restricted K3s visual requalification, exhaustive accessibility verification, and production release remain open.

[Persistent desktop capture](calendar-1440-light.png) · [Persistent mobile capture](calendar-390-dark.png) · [Active manifest and grant checks](owner-manifests.txt) · [Recovery result](recovery-results.txt)

The rollout checked manifests with Registry `verify-package` and live staging on AMD64, built the pinned Shell and Calendar browser targets, ran Calendar `tests/run-storage.sh` and `tests/run-service.sh`, and ran the three Office unit suites with `npm test -- --maxWorkers=2`. It reused the qualified Mail, Files and Office frontend builds because the baseline reconciliation left those sources intact.
