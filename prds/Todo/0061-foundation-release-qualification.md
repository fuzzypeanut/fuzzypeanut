# Follow-up PRD — Foundation release qualification

Status: **Open.** Under the definition of done of 2026-12-13 ([decision register](../../docs/decisions.md#definition-of-done-and-sequencing-owner-directed-2026-12-13)), this PRD owns the production release gates of every PRD: security findings, production qualification and owner production approval. Manual owner gates are on the [owner checklist](../../docs/owner-checklist.md).

**[Owner decision of 2026-12-24](https://github.com/fuzzypeanut/fuzzypeanut/issues/246).** Qualify Linux AMD64 while the pause applies. Track the outstanding ARM64 retained-uninstall investigation in [#227](https://github.com/fuzzypeanut/fuzzypeanut/issues/227). Resume native ARM64 builds after stable 1.0 and complete dual-architecture qualification before claiming ARM64 support.

Owner-approved transfer from [PRD 0004](../Done/0004-shell-design-sdks.md#controlled-development-integration).

## Dependencies

PRDs 0001–0005, architecture and security contracts, verification records and the production disposition register.

## Acceptance and traceability

- Manual screen-reader verification is mandatory for release. Preserve keyboard, responsive widths, typography and zoom, theme, density, forced colors, reduced motion and broader accessibility requirements plus automated regressions.
- Qualify native ARM64, complete deployment resource evidence, production failure and recovery, downstream Gateway/Shell/cache/subscription revocation, and the full production deployment and security gates on the applicable Compose and Helm targets.
- Retain production vulnerability remediation and digest-scoped security obligations. The [register](../../docs/infrastructure-findings.md) lists the open findings of the infrastructure images by digest, and CI refuses unlisted ones; accepting any needs the owner. Keep the fixture-projected workload credential limitation explicit and qualify supported provisioning before production release.

## Third-party notices and license bundles (owner direction, 2026-12-08)

Every binary release is blocked until each published artifact carries its own notices. The artifacts are each container image, frontend bundle, signed plugin package, SDK package and Helm chart.

| ID | Requirement |
| --- | --- |
| N-1 | The release pipeline generates, for each artifact, a notice bundle with the full license text and copyright notices of every third-party component it contains, together with the FuzzyPeanut `LICENSE` and `NOTICE`. For an image this covers the Rust crates and the standard library, musl and the root certificates of each statically linked binary. For a frontend it covers the bundled npm packages and fonts. |
| N-2 | The bundle ships inside the artifact (for example `/usr/share/licenses/` or a bundled `LICENSES` file) and is also published next to it. |
| N-3 | Generation comes from the locked dependency graph and the built artifact, not from hand-maintained lists. The SPDX SBOM and the notice bundle come from the same inputs. |
| N-4 | MPL-2.0 components include their source-availability statement. OFL fonts include their license and copyright notices. |
| N-5 | The release fails if any component in an artifact has an undeclared license, a license outside the approved policy ([docs/licenses](../../docs/licenses/README.md#dependency-licensing-policy)), or a missing notice. |

### Where each artifact stands (2026-12-28)

| Artifact | N-1 to N-5 |
| --- | --- |
| Container images | Met by `tools/distribution/notices.sh` and `describe_image.py` in every `Container candidates` and `Release` run ([PRD 0040](0040-official-container-distribution.md#increment-1-notice-bundles-and-sbom-coverage)). The bundle is in the image and attached to it as a referrer. |
| Frontend modules and signed plugin packages | The package serves one `main.js`. The release puts the module's notices inside it, generated with the image's bundle, and refuses a module without them (`tools/distribution/module-notices.py`). The bundle attached to the application's image also has them. Code vendored inside an npm package is covered by the notices in its sources and, for a pre-built file, by a reviewed text for that exact version in `tools/distribution/notices/licenses`; the build fails when a source map names a package without one. **Limit:** vendored code without a comment, a source map or a dependency entry cannot be detected. |
| SDK packages and the design system | They contain only FuzzyPeanut sources and code compiled from them, and declare third-party packages as dependencies. The `sdk` job checks `LICENSE` and `NOTICE` in each package. Publishing them needs the owner (PRD 0052 D-3). |
| Helm charts | They contain only FuzzyPeanut files. The `Release` dry-run packages every chart from the signed installer and checks `LICENSE` and `NOTICE`. |

The first real release still has to show the published copies ([PRD 0040](0040-official-container-distribution.md) A-4). Third-party infrastructure images are referenced by digest and not rebuilt.

## Verification status

Automated browser accessibility checks, live AMD64 Compose and Restricted K3s slices, and emulated ARM64 passed. Manual screen-reader, native ARM64 and full production qualification remain open. [Original acceptance](../Done/0004-shell-design-sdks.md) · [Verification record](../../docs/verification-prd-0004.md)

### Acceptance by item (AMD64, 2026-12-28)

Hosted jobs are those of the `Complete-suite installer`, `Small-host installer qualification` and `Release` workflows. All of them passed at `416319b`, before the restart of the K3s node was added; the `helm-replicas` job of pull request #284 proves that one.

| Item | Evidence | Still open |
| --- | --- | --- |
| Accessibility | Shell: forced colors, reduced motion and five widths in `shell-browser`. Both Shells and all seven applications: WCAG 2.2 A and AA rules of axe-core, keyboard, focus, 320-pixel reflow, forced colors and reduced motion in `clean-install` ([test](../../tools/installer/tests/accessibility.mjs)) | Nothing automated: the phase passed on 2026-12-29 at `c2f8cba8` with the fixed applications pinned ([job](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/52544554245/job/162573513517)). The [only listed finding](../../tools/installer/tests/accessibility-known.json) is the size of the Documents ruler handles, which WCAG 2.5.8 excepts because two dialogs do the same. Manual screen-reader review (owner). |
| Native ARM64 | None claimed | All of it, after 1.0 |
| Deployment resources | The suite installs, runs, backs up and restores with Docker capped at 4 GiB (`install-4gib`). [Six members in each of three editors](../../docs/verification-prd-0061-application.md#sustained-office-collaboration) and [three replicas](../../docs/verification-prd-0061-platform.md) are measured. | Office figures with the merged editors |
| Failure and recovery | Loss of each service replica, of PostgreSQL and of the whole K3s node (`helm-replicas`; the host's file cache survives, so this does not prove safety against power loss); Docker daemon restart (`clean-install`); backup, removal, restore and administrator recovery (`clean-install`, `helm`); update and rollback (`upgrade`, `release-install`) | Power loss of the host |
| Revocation downstream | Gateway routes, sessions, device credentials, open transfers and delegated proofs on every replica within five seconds (`helm-replicas`). An open Shell page loses a disabled application's actions within five seconds without a reload (`clean-install`, `helm`). The services keep no shared cache and no broker subscription, so there is none to revoke; adding one reopens this item. | None on AMD64 |
| Workload credentials | The older fixtures projected these credentials themselves. The installer does not: the controller issues each workload's certificate and readiness key from the installation's workload CA, binds them to its execution, and replaces them on restart, update and rollback (PRD 0031 increment 3; `clean-install`, `helm`, `release-install`). | None on AMD64 |
| Vulnerabilities | Every first-party image is scanned and refused with a high or critical finding (`Release`) | Disposition of infrastructure images; [VersityGW](../../docs/licenses/versitygw.md#decision-for-the-owner) (owner) |
| Notices | See N-1 to N-5 above | The published copies, at the first real release |
| Production approval | | Owner |

### Who clears what remains

- **Platform gates run on 2026-12-27 (AMD64):** recovery and revocation with three replicas, the OIDC browser cases on Restricted K3s, seven-application replacement parity on Restricted K3s, and the VersityGW and Presentations advisory reviews ([record](../../docs/verification-prd-0061-platform.md)). They are no longer open engineering work. VersityGW needs an [owner decision](../../docs/licenses/versitygw.md#decision-for-the-owner).
- **Owner:** the [owner checklist](../../docs/owner-checklist.md) (screen-reader reviews, client and Office interoperability, signed owner-dev releases, acceptances), vulnerability and licence exceptions, and production approval.
- **Blocked by the pre-1.0 pause:** every ARM64 gate.
- **Engineering, still open:** a run of the sustained Office collaboration with the pinned editors, the proposed points of G-6 [below](#security-and-operation-of-contacts-calendar-and-files-g-6-proposed), and a power loss of the host, which is a [question for the owner](../../docs/owner-checklist.md#open-questions).
- **Application gates:** shared-calendar CalDAV writes (0012-4) passed on signed Compose and Restricted K3s in the hosted `clean-install` and `helm` jobs on 2026-12-28 (AMD64), which run them on each change. Sustained collaboration in Documents, Spreadsheets and Presentations passed with unmerged editor fixes and a provisional load, on both with an earlier version and on Compose with all but the last fix ([record](../../docs/verification-prd-0061-application.md)). All of these fixes are merged and pinned since. It stays open for 0014-3, 0015-3 and 0016 until it passes with the pinned editors. Presenter and audience windows passed on Compose on 2026-12-28 with the Presentations fix, which is pinned since ([record](../../docs/verification-prd-0061-application.md#presenter-and-audience-windows)). That gate of 0016 stays open until the test passes with the pinned version, on Restricted K3s too. `installer.yml` runs both tests on both targets when it is started by hand; those steps have not run yet.

### Security and operation of Contacts, Calendar and Files (G-6), proposed

**Proposed on 2026-12-29; the owner has not seen this list yet.** It says what the "security and operational qualification" of gate G-6 in PRD 0095 consists of. The evidence is from the hosted runs at `54079505`. Every application pin has changed since, so everything must pass again on the release candidate.

| Property | Proven by | Missing |
| --- | --- | --- |
| Members and organizations are separated | Service tests of all three | |
| Roles, shares, and withdrawal on the next request | Service tests of all three; `helm-replicas`: policy withdrawal for Contacts and Files | Calendar with several replicas |
| Device passwords: scope and revocation | Service tests of all three; `clean-install` refuses a revoked CardDAV and WebDAV device | A run of the new check for a revoked CalDAV device (`foundation-applications.mjs`) |
| CalDAV writes in shared calendars | `clean-install`, `helm` | |
| Hostile input, within the memory limit | Contacts: hostile cases, 48 requests at once in 128 MiB. Files: names, damaged chunks, quotas, XML | Many hostile requests at once for Calendar and Files |
| Outgoing connections | Contacts: imports. Calendar: unapproved destinations and redirects are refused. Files: only approved storage | Calendar: an approved name with another address, an oversized and a slow feed |
| Safety in the browser | Files: previews under the Shell's content security policy | Tests with markup in the texts: merged for [Contacts](https://github.com/fuzzypeanut/contacts/pull/32), written for Calendar |
| Audit without content | Service tests of all three | |
| Known vulnerabilities | Scans of every first-party image with its Rust packages | [VersityGW](../../docs/licenses/versitygw.md#decision-for-the-owner) (owner) |
| Backup, restore, update and rollback | `clean-install`, `helm` and `upgrade` with a contact, a folder with a file, and a calendar | A run with the new records: a changed recurring event, a photo, two file revisions, the trash, and shares in all three |
| Loss of a service or the node | `helm-replicas`; Files without its storage | Writes under load for each application |
| Load | Contacts: 25,000 records. Files: a 256 MiB file and a folder of 5,000 items | A Calendar measurement in a hosted run |
| Real clients | rclone for WebDAV | Thunderbird, Apple and DAVx5 ([owner checklist](../../docs/owner-checklist.md)) |
| Security review | | The written reviews, and the owner's decision whether a person must do them |

### Follow-ups after 1.0

- **A lost runtime password without a backup (Compose).** There is no tested repair. A command should set a new password for a plugin and write it to the workloads of every organization that installed it, without running migrations. `provision` does not do this: it migrates first, and organizations with different versions would lock each other out ([current advice](../../components/deployment-controller/README.md)).
- **Applications without a container health check.** The Contacts container has none, so on Compose `suite.sh health` counts it as running as soon as it has started, even if it exits a moment later.
- **Small targets in the week view of Calendar.** With four appointments at the same time in a 1440 pixel wide window, an appointment is about 13 pixels wide and its resize handle about 21, below the 24 pixels of WCAG 2.5.8 (seen on 2026-12-29). The accessibility check has only two at the same time, and those pass.
- **Calendar servers whose address changes.** Calendar connects to one fixed address per server, which `suite.sh outside-access calendar-subscriptions add` looks up. Following a name's changing addresses safely needs work in Calendar.
- **sqlx 0.9.1.** It repairs two faults of 0.8.6: closing a connection over TLS that may never end ([4449](https://github.com/transact-rs/sqlx/issues/4449)), and a transaction left open by a cancelled `begin` ([4393](https://github.com/transact-rs/sqlx/issues/4393)). The services avoid these two when a connection returns to the pool (`tidy` in the Registry's `catalog.rs`). A third fault is already fixed in 0.9.0: over TLS, a large statement can stop half sent. For it, 1.0 uses a patched copy of `sqlx-core` 0.8.6 from this repository, in all repositories. **Remove that copy with this upgrade.** 0.9.1 needs Rust 1.94.0; the build images have 1.93.1. The connections still keep large buffers, so that part of `tidy` stays. A database host that vanishes without closing its connections is not covered by either version ([4349](https://github.com/transact-rs/sqlx/issues/4349)). `tidy` has no time limit of its own either: if the database stops answering for good while it reads, that connection stays taken. Add a limit of about 90 seconds after which the connection is dropped.
- **Load of Calendar in hosted CI.** The measurement exists (`CALENDAR_MEASURE=1` in Calendar's `tests/run-service.sh`: eight clients for 30 seconds over 6,600 events), but `tests/compat.sh` does not switch it on.
- **Mail, blocked senders ([0067](https://github.com/fuzzypeanut/mail/blob/main/prds/Done/0067-mail-settings-and-blocked-senders.md)).** Read every author of a message for blocking also when its header is over the limits of Mail's `VERIFICATION.md`, or name the limit there.
- **Mail, synchronization.** Hold less of the shared memory while a mail server answers slowly, so that opening a very large message does not have to be tried again. Treat a large message like one over the header limits when its server does not send a part of a header.
- **Contacts, CardDAV.** Share the places for waiting expensive reports more evenly between members, and free a parsed request before it waits. Three comments are out of date: the largest answer in `src/dav/props.rs`, what keeps waiting requests small in `src/capacity.rs`, and the role of the database pool in the `carddav_hostile` test.
- **Documents, Spreadsheets and Presentations, memory.** Each limits large saves only among its own requests. Measure large saves in all three at the same time. The release of the turn when a client disconnects was measured only in Documents.
- **Spreadsheets, content limit.** The limit for large workbooks applies when content is added, not to what was stored before it existed. Close to it, a small edit, a duplicate or a restore can be refused. Apply it evenly and measure more kinds of content.
- **Documents, Spreadsheets and Presentations, storage.** Deleted files and removed content count towards the member's space until the organization is purged. A purge loses audit records that were not delivered yet. A copy that Spreadsheets makes at an interval can be dropped a little early when the space is full.
- **OpenAPI files of Documents, Spreadsheets and Presentations.** They do not describe the new refusals for storage and size completely, nor the new fields of the history.
- **`suite.sh start` with a disabled application.** It warns that the application did not start and advises to start it, although it is meant to stay off. Only the message is wrong. `missing_applications` already treats this case as normal; `start` should use the same check (seen on Helm, 2026-12-29).
- **Small faults in the editors' screens.** Documents can offer "Recover unsent edits?" after a reload right after a save, although everything is saved. In Presentations, the grey prompt of an empty text box is off-centre. In Spreadsheets, the library is wider than a window of 390 pixels.
- **Browser tests of the editors.** `native-browser.mjs` and `increments-browser.mjs` of Spreadsheets expect an earlier interface. `library-browser.mjs` of Documents should skip the document from before the migration only for the answer 404. The hosted `clean-install` job could run the browser tests of Documents; it needs three member accounts, a way to remove a member from a group, and `jszip` in the browser image.
- **Applications should end at the stop signal (SIGTERM).** None of the seven handles it (read in the source on 2026-12-29, not measured). On Helm an old Pod therefore lives until Kubernetes ends it after 30 seconds. The installer waits for that when it restarts one application, for example at `suite.sh outside-access`, so the command takes about 55 instead of 24 seconds (measured on K3s, 2026-12-29). On Compose, Docker waits 10 seconds. An application should finish its open requests and then end.
- **Deployment controller, after the change that keeps applications running while the Registry does not answer.** No live test covers a workload that is already missing when its application is disabled, or a removal that goes on after the Registry was silent for ten seconds. On Kubernetes, `observe_running` in `kubernetes.sh` can report success before a recreated workload is ready, if the Kubernetes API was away for a moment (read in the source, not seen).

- **The page that closes an application when a check gets no answer.** The Shell asks at most 1.8 seconds for each check and then reloads the page, so a busy server can close applications to which the member has access. In the worst case an application whose access was withdrawn stays on the page for up to 5.6 seconds instead of five. A rule with one deadline of 4.5 seconds was tried and taken out before 1.0.0, because it caused more reloads on a busy host ([decision](../../docs/decisions.md#mail-hosting-after-100-and-two-repairs-before-it-owner-directed-2026-12-29)).
- **The clean-up of `tools/installer/tests/backup-consistent.sh`** stops leftover processes by the name of its temporary directory. It should stop them by their process IDs.

### Observations without a known cause

- **One 503 for the settings list during an installation (2026-12-28).** In the install job of [Files #33](https://github.com/fuzzypeanut/files/pull/33) the Gateway answered one `GET /api/v1/admin/application-settings/organization` with an empty 503, while the server's list succeeded on the same page. Only two places give that answer for the whole list: every request place was taken, or the route catalog could not be read. A single application that fails is reported inside a 200 instead. That job's Gateway did not log which it was. The Gateway now logs a refused place and names the service that failed, and the page repeats the read (PRD 0066), so a recurrence no longer hides the application and leaves a trace. A slow first plan of the Registry's catalog views, which is repaired in the same change, is a possible cause but is not proved: that installation was a few minutes old. Look at the log if it occurs again.

## Gates moved here from closed PRDs (2026-12-13)

These were left open when their PRDs moved to Done. Each is a release gate, not implementation of the original PRD.

| From | Gate |
| --- | --- |
| [0005](../Done/0005-conformance-plugin.md), [0005-3](https://github.com/fuzzypeanut/contacts/blob/main/prds/Done/0005-3-contacts-carddav-protocol-conformance.md) Contacts | Manual accessibility review and security qualification of Contacts and CardDAV; automated accessibility checks run in the suite test. Cross-adapter uninstall is documented with its remedy ([Registry](../../components/registry/README.md#uninstall-after-moving-between-compose-and-kubernetes)); no open work. |
| [0006](../Done/0006-initial-administrator-recovery.md) administrator recovery | Measured with three replicas on 2026-12-27 (AR-4, [record](../../docs/verification-prd-0061-platform.md#recovery-and-revocation-with-three-replicas)). The chart and Compose still run one replica of each platform service. No open work. |
| [0012-4](https://github.com/fuzzypeanut/calendar/blob/main/prds/Done/0012-4-calendar-interoperate.md) Calendar | Shared-calendar CalDAV writes passed on signed Compose and Restricted K3s on 2026-12-28 ([record](../../docs/verification-prd-0061-application.md#shared-calendar-caldav-writes)). Automated accessibility checks run in the suite test. Still open: production, recovery, manual accessibility review and security qualification. |
| [0013](https://github.com/fuzzypeanut/files/blob/main/prds/Done/0013-files-native.md) Files | ARM64 measurements. VersityGW was upgraded to 1.12.0; its remaining advisories and GPL-2.0 base packages need an owner decision ([review](../../docs/licenses/versitygw.md)). |
| [0014-3](https://github.com/fuzzypeanut/documents/blob/main/prds/Done/0014-3-documents-collaboration.md) Documents | The collaboration performance follow-up: p50, p95 and p99, correctness, CPU, memory and storage growth under longer mixed editing with more editors and larger documents. Public redistribution notices and provenance ([LICENSING](https://github.com/fuzzypeanut/documents/blob/8a8831d430ca78feb6031080da60c88a04ff9696/LICENSING.md)). |
| [0015-3](https://github.com/fuzzypeanut/spreadsheets/blob/main/prds/Done/0015-3-spreadsheets-collaboration.md) Spreadsheets | Sustained collaboration with representative large workbooks, ARM64 and public redistribution. |
| [0016](https://github.com/fuzzypeanut/presentations/blob/main/prds/Done/0016-presentations-native.md#outstanding-qualification) Presentations | Public redistribution, sustained enterprise performance, and presenter and audience synchronization through session expiry. |
| [0019](../Done/0019-oidc-profile-and-binding-administration.md) OIDC administration | ARM64 browser runs. The profile and migration cases passed on Restricted K3s on 2026-12-27 ([record](../../docs/verification-prd-0019.md#restricted-k3s-browser-runs-2026-12-27)). |
| [0020](../Done/0020-public-styling.md) public styling | Manual accessibility review and performance; automated accessibility checks run in the suite test. Seven-application replacement passed on Restricted K3s on 2026-12-27 ([record](../../docs/verification-prd-0061-platform.md#replacement-of-all-seven-applications)). |
| [0031](../Done/0031-installation-from-sources.md) installation from sources | The live `fp-generated-*` Secret deletion (I7-15) runs on Restricted K3s in the `provisioning` job: the controller's own watcher deletes it and keeps an operator's Secret of that name. The Registry rows in that test are fixtures; the data owner's signed purge receipt is checked in the `sources` job. No open work. |

