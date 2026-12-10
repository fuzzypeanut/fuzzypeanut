# Calendar Increment 1 controlled-development verification

Calendar branch merge `59704df` incorporates approved main `56f547a` and preserves the original personal scheduling commit `dfdd89f`. The personal scheduling application adds Audit delivery at `f8e594a`. Qualification used AMD64 Docker images, the integrated platform implementation and synthetic records and identities.

## Candidate

| Artifact | SHA-256 |
|---|---|
| Calendar AMD64 OCI image | `308f281cf0bc767b0db812862f30caa2964053629e60a9cce03fd5cfd0b9108e` |
| Calendar Shell module | `cddd363e9c03290c81199cb651c311efb93e1ffc4b78dc202d281f2ab15b43fc` |
| Calendar API OpenAPI contract | `f1070a077f1a7667cd95981f635690dcee320513f6c68331a06f73e94682d9d8` |

Both disposable installations used the same digest-bound `1.0.0-dev.2` package. The test publisher key and workload credentials belong to the qualification fixture. For owner-dev, use its separately approved publisher, fresh fence credentials, independent application database and scoped Audit signer.

## Component and service commands

```sh
docker build -f components/calendar/Dockerfile -t fp-calendar-api:sync-59704df .
docker build --target artifact -f components/calendar/Web.Dockerfile -t fp-calendar-web:sync-59704df .
CALENDAR_IMAGE=fp-calendar-api:sync-59704df CALENDAR_MEASURE=1 bash components/calendar/tests/run-service.sh
```

The Rust build passed two DST and all-day tests. The frontend build exercised the Calendar mount, four calendar views, move and resize, quick and full forms, 320 px layout and shared dark theme in Chromium. The direct mTLS fixture passed canonical actor and organization scoping, four-way same-key retry, conflicting intent, stale and missing revisions, persistence across service restart and two actor-attributed metadata-only Audit records delivered after an outage. Synthetic scoped proofs were used only by the direct service fixture.

## Signed Shell qualification

The test operator staged the image manifest, config and layers, frontend and API artifact with `package.py`. The Registry verified the publisher signature and staged bytes, admitted Rust and TypeScript SDK declarations, approved `org.example.calendar.personal`, and issued independent target fences. The primary commands were `fp-registry catalog trust`, `stage`, `approve`, `intent` and `prepare-execution`. Each target used `fp-deployment-controller inspect-handoff TARGET ORG REQUEST FENCE`, `reconcile-connected TARGET ORG REQUEST FENCE` and `activate-connected TARGET ORG REQUEST FENCE`.

The controller rejected the initial loopback registry reference with `INVALID_WORKLOAD`. Docker's offline image store subsequently resolved `registry.calendar.test/calendar@sha256:308f281cf0bc767b0db812862f30caa2964053629e60a9cce03fd5cfd0b9108e` to the exact staged manifest and reported that reference in `RepoDigests`. The controller accepted that DNS-format reference without an external upload, relaxed validation or changes to host registry trust. K3s imported the same OCI bytes via `ctr -n k8s.io images import` and named them using the verified signed digest.

- Restricted K3s used the controller's exact-identity `FP_KUBERNETES_APPLICATION_CONFIG` projection and operator-approved egress for DNS, PostgreSQL, Authorization and Audit. The actual Shell was installed with `helm upgrade --install qualification-shell /chart -n fuzzypeanut-system --kubeconfig /fixture/kubeconfig -f /fixture/shell-values.yaml`. The frontend was the staged Registry-verified module. K3s used private services for the isolated Compose authorities. The operator checked that the controller could neither read workload Secrets nor create an arbitrary deployment.
- Chromium ran `node /fixture-test/signed-browser.mjs create` through the Helm Shell after opening the native enrollment UI. It authenticated with a real synthetic Identity account, verified anonymous denial and performed a create and revision-protected edit using the signed module. After deleting the Calendar Pod and waiting for the Deployment to replace it, `node /fixture-test/signed-browser.mjs persisted` found the edited record through Shell reload. Platform Audit contained two attributed, metadata-only records for those writes.
- Compose admitted and activated the same signed package in a second synthetic organization with a separate Calendar database. The Shell verified the same current Identity session and denied an anonymous request. `node /fixture-test/signed-browser.mjs isolated-organization` observed an empty initial date range and then created and revision-edited a new event through the exact signed route. After restarting the Calendar container, the `persisted` phase reopened the edited record and confirmed it again after Shell reload. Platform Audit contained two attributed, metadata-only records for the Compose organization.

The browser fixture takes `CALENDAR_APP_ORIGIN`, `CALENDAR_ADMIN_ORIGIN` and `CALENDAR_ORGANIZATION`, plus `CALENDAR_APP_ADDRESS` for the private K3s forward. It uses the Playwright image from the Shell tests and a disposable `/state` mount. Enrollment and browser storage state are private fixture inputs.

## Workloads

Each timed read run used 6,601 total events with 301 events in the seven-day query. End-to-end runs used `node /fixture-test/signed-browser.mjs measure` for eight parallel readers and a writer creating and deleting out-of-range events while the read result remained stable. All durations were 30 seconds. This measures the specific disposable AMD64 workload. Hardware scaling, ARM64 and production qualification remain separate.

| Path | Successful operations | Read latency p50 / p95 / p99 | Resource observation |
|---|---|---|---|
| Direct Calendar HTTPS and Authorization | 6,843 reads | 30.8 / 63.2 / 79.7 ms | Post-run Calendar 5.328 MiB and PostgreSQL 108.2 MiB |
| Signed Helm Shell and Restricted K3s Calendar | 3,322 reads and 90 writes | 70.9 / 124.5 / 133.8 ms | Calendar used 7.51 CPU-seconds and reached a 4,018,176-byte working-set sample at the end. Shell used 7.65 CPU-seconds with a 3,747,840-byte ending sample. |
| Signed Compose Shell and Calendar | 2,998 reads and 86 writes | 88.6 / 107.2 / 120.3 ms | During the run Calendar sampled at 5.816 MiB and 25.95% CPU. Shell sampled at 6.453 MiB and 30.53% CPU. PostgreSQL sampled at 371.1 MiB and 84.02% CPU. |

The measured runs returned zero errors and zero incorrect read results. No tests modified persistent owner-dev or other worktrees.

## Persistent owner-dev integration

The owner accepted Increment 1 at `aad7d07` for private controlled development. The signed dev.2 package runs in the independent `owner-calendar` organization at [Calendar](https://fp-app.localhost:18443/apps/owner-calendar/org.example.calendar). The separate Contacts and Calendar conformance installations were retained.

The Registry was rebuilt from approved baseline `56f547a` using `docker build -f components/registry/Dockerfile -t fp-calendar-registry:56f547a .`. The previous Registry image and a private Registry-only PostgreSQL backup were retained. The new Calendar package reused the existing approved development publisher and the exact qualified backend, frontend and OpenAPI digests. Registry `verify-package` and `catalog stage` agreed on candidate `sha256:6cb0f1d19e3fa38d935ffa7037aabfb88d74907cd568ede288140f976039528e`. The operator used `catalog approve`, `catalog intent` and `catalog prepare-execution` for `owner-calendar` and `calendar-native-dev2`. The controller and activator then ran `reconcile-connected compose owner-calendar calendar-native-dev2 FENCE` and `activate-connected compose owner-calendar calendar-native-dev2 FENCE` with operator-projected exact-fence credentials.

The Calendar schema migrated in a new app-owned database on the existing `fuzzypeanut-owner-dev_postgres-data` volume. Both Shell listeners were verified at `127.0.0.1:18443` and `127.0.0.1:18444` with working authentication-method endpoints. Audit is reachable by Calendar on the existing private connected network. The existing fixture limitations for Docker controller access, manual credentials and controlled development still apply.

A temporary native account signed in through the loopback Workspace Shell in Chromium. From the organization picker and navigation links, it opened Calendar, created an event, reopened the event after reload, and deleted it. It switched to Contacts, created and reopened a contact after reload, and deleted it. The platform Audit ledger recorded the two Calendar mutations against the temporary actor without event content. The original Contacts policy snapshot was restored exactly after the test, the temporary actor was disabled and unlinked, and its credential files were removed. The native lifecycle reconciliation returned `running` after verification. Production release and Calendar increments 2–4 remain open.

## Increment 2 controlled-development qualification

The signed `1.0.0-dev.3` candidate ran on disposable AMD64 Compose and Restricted K3s with different organizations and app-owned PostgreSQL databases. Both targets used the same package and publisher trust record. The fixture publisher and credentials are scoped to this qualification.

| Artifact | SHA-256 |
|---|---|
| Registry candidate | `6b65dcbd65c10f72de7a3e1458259a8a935b1301e23dc8e4bf6dc5ce90cf33c5` |
| Calendar AMD64 OCI image | `f159f37d59754edcc16416816f2816b55bacc1753fd4a27ff44913ca403eb7fc` |
| Calendar Shell module | `8e85450751d8c5d9c76a4a1d6d5c0e5562542df763a7168e12d80a8d657d1ffd` |
| Calendar OpenAPI contract | `73ba07f5f7d20bf2029ce40d057f651884489e30e3e1e8d20e7edf9cf5c10cdd` |

### Scoped membership and Calendar service

```sh
docker build -t fp-authorization:calendar-groups components/authorization
docker build -f components/calendar/Dockerfile -t fp-calendar-api:inc2-groups .
docker build --target browser -f components/calendar/Web.Dockerfile -t fp-calendar-browser:inc2-groups .
docker build --target artifact -f components/calendar/Web.Dockerfile -t fp-calendar-web:inc2-groups .
CALENDAR_TEST_SUBNET=198.18.234.0/24 bash components/calendar/tests/run-storage.sh
CALENDAR_IMAGE=fp-calendar-api:inc2-groups \
  CALENDAR_AUTHORIZATION_IMAGE=fp-authorization:calendar-groups \
  CALENDAR_UPGRADE_IMAGE=fp-calendar-api:sync-59704df CALENDAR_TEST_SUBNET=198.18.234.0/24 \
  CALENDAR_INCREMENT_TWO=1 CALENDAR_GROUP_TEST=1 CALENDAR_MEASURE=1 CALENDAR_RECURRING_LOAD=1 \
  bash components/calendar/tests/run-service.sh
```

- The standalone Authorization fixture ran `python /app/conformance.py` from `components/authorization/tests/conformance.py` with its hash-pinned requirements, the built Authorization executable and an isolated PostgreSQL database. It passed positive membership, nonmembership, missing caller authentication, mismatched organization, wrong route, unadmitted group, and membership withdrawal on the next check. The policy regression also observed 32 post-commit denials in 49 ms and preserved denial through restart.
- The live Calendar service fixture used synthetic actor delegations through mTLS and real PostgreSQL, Authorization and Audit. It migrated an Increment 1 event through schema 0006 and checked persistence, revision conflicts, concurrent idempotency, delayed Audit delivery and actor attribution. It verified all five individual sharing levels, limited group access, unadmitted group denial, membership withdrawal, private and custom visibility, search redaction, free/busy, recurrence split and exception identity, the three deletion scopes, and DST transitions in New York and Berlin.
- The containerized Rust build passed all five Calendar unit tests. The browser build passed Svelte checks and the Chromium component fixture, including views, layout, dark theme, visibility, recurrence entry, timezone search and conditional DST fold controls. PostgreSQL storage regression passed.

### Signed Shell

The approved Registry staged the digest-bound artifacts using `fp-registry catalog trust`, `stage`, `approve`, `intent` and `prepare-execution`. The controller used `inspect-handoff` and `reconcile-connected` for distinct Compose and Kubernetes fences. Each target reached `running` before its own `activate-connected`. The private K3s test node loaded the signed image from the local OCI store. Its Calendar and Helm Shell ran under Restricted admission. The fixture verified denial of arbitrary deployment and workload Secret reads by the controller. K3s used approved DNS, PostgreSQL, Authorization and Audit access to the isolated platform, with a separate Calendar database and a projected credential for the exact workload identity.

The actual Compose Shell ran `node /test/signed-browser.mjs create` in Chromium with a native provider enrollment. The Helm Shell ran `isolated-organization` with the live Identity session and verified an empty initial range in its separate organization. Both ran `increment-two` with a group grant created in the workspace sharing dialog, persisted via Gateway and read back from the protected API. The same phase wrote a recurring event, cancelled an occurrence, and verified the resulting dates via authorized search. The `persisted` phase reopened the revision-edited event after a Compose container restart or K3s Pod replacement and Shell reload. Audit contained actor-attributed sharing and event mutations in both organizations without event content. A second native account used `sign-in-member` and `group-member` to read the two permitted occurrences on both targets. Its responses omitted the notes, location and occurrence identity. The next `group-withdrawn` request returned an empty result in both existing sessions after the Authorization policy revision removed only the group membership. The account retained its application route entitlement.

### Populated workload measurements

Each measurement used an isolated fixture with 6,600 ordinary events, 60 series and 10 cancelled occurrences, in addition to its smoke events. The direct test used eight readers. Each signed `measure` phase ran eight readers plus one writer creating and deleting out-of-range events. Runs lasted 30 seconds with zero errors or mismatched read payloads.

| Path | Completed operations and matching rows | Read p50 / p95 / p99 | Resource sample |
|---|---|---|---|
| Calendar HTTPS and Authorization | 2,848 reads, 471 matching rows | 81.2 / 123.0 / 142.7 ms | Calendar 5.609 MiB and PostgreSQL 106.1 MiB after the run |
| Signed Compose Shell | 755 reads and 54 writes, 473 matching rows | 308.1 / 426.6 / 509.9 ms | Calendar 5.246 MiB and 25.28% CPU, Shell 5.203 MiB and 11.81% CPU, PostgreSQL 356.1 MiB and 27.63% CPU during the run |
| Signed Helm Shell and Restricted K3s | 772 reads and 58 writes, 473 matching rows | 305.2 / 407.2 / 442.9 ms | Kubelet sampled working sets of 4,562,944 bytes for Calendar and 3,809,280 bytes for Shell |

These results describe one controlled AMD64 workload. Owner-dev integration requires a separately approved publisher signature, exact-fence workload credentials, and the organization-specific Authorization group admission file. Persistent owner-dev and the other application worktrees were untouched. Production release remains blocked.

### Persistent owner-dev integration

The owner approved Calendar Increment 2 at `37aa8d7` and the scoped Authorization implementation at `25e08be` with conformance at `d71a366`. The Calendar branch merged local main `f344637`, which includes the verified native Documents deployment.

The operator signed the exact qualified backend, frontend and contract with the admitted owner-dev publisher. `fp-registry verify-package` and `fp-registry catalog stage` agreed on owner-dev candidate `sha256:3433c4ee98c081767802c452b359b6d9e1516b1c43227e75d50bf1496be5ac7f`. Private pre-change Calendar, Authorization and Registry database dumps were retained under the deployment's backups directory. Calendar migrations 0003 through 0006 ran against the existing `fp_calendar_native` database. The stateful replacement used `catalog revoke-approval`, `catalog uninstall-retain`, `catalog approve`, `catalog intent` and `catalog prepare-execution`. The registry reported `data: retained` for dev.2. The fresh dev.3 fence reached `running` and activated through `activate-connected compose`.

The current Authorization image was installed for the existing service. The group admission file binds `calendar-review` to the `owner-calendar` organization and the `personal` route. The Calendar review used two temporary canonical accounts and the actual Workspace Shell. The calendar manager granted availability-only and limited access from the sharing dialog. The recipient saw Busy with availability-only access, saw the permitted recurring event titles with limited access, and could neither read the restricted notes and location nor find a private title through search. An occurrence cancellation remained in effect. After the group membership was removed, the recipient's existing authenticated session immediately returned an empty result while the organizer could still see the series. Audit recorded actor-attributed Calendar mutations.

The review also opened Contacts and Documents from the live Shell and successfully read through both protected APIs. Ordered row counts and digests matched for existing Calendar events, Contacts records and Documents records before and after the integration. Temporary changes to the three organization policies were restored. The two test identities were disabled and unlinked, and their review data and temporary credential files were removed. PostgreSQL retained the `fuzzypeanut-owner-dev_postgres-data` volume, and Shell listeners remained `127.0.0.1:18443` and `127.0.0.1:18444`.

The shared Authorization conformance fixture passed again with the qualified Authorization image. The Calendar service regression passed with the same image and the Increment 1-to-2 migration on disposable PostgreSQL. A disposable copy of `components/gateway/tests/run-tls.sh` used `fp-authorization:calendar-groups` and explicit test-network IPAM. The command ran with `FP_TEST_REGISTRY_IMAGE=fuzzypeanut-registry:prd0005-sdk FP_TEST_GATEWAY_IMAGE=fuzzypeanut-shell:owner-dev FP_GATEWAY_WITHDRAW=workload FP_TEST_RELEASE_CHANGE=1 FP_TEST_UNINSTALL=1 FP_TEST_RELEASE_TRANSITION=1`. It passed signed admission, lifecycle and routing, denial before contacting the workload for forged sessions, session and entitlement withdrawal, loss of authority, workload revocation, and approval and fence isolation. Open [Calendar](https://fp-app.localhost:18443/apps/owner-calendar/org.example.calendar) for controlled owner review. Calendar Increment 3 has not begun. Production release remains blocked.

## Increment 3 collaborative scheduling qualification

The independent scheduling implementation was verified on the Calendar branch. The private signed `1.0.0-dev.5` candidate was `sha256:d60128f4121558c0a462e341d9bf6d4d84354dbed350c486a215792e33c8df9f`. Both disposable targets used the same backend digest `sha256:dec08a0f952f7d6770665ffef54b5e422138034197942ab467d5ad31ceec3d69` and frontend digest `sha256:a31ea442925a482dc8a471647058779f7a9925cec14ee46638c8226af0ddafda`.

- The live Compose Shell exercised independent native organizer and recipient sessions. The organizer added a canonical account to a private event with two reminders. The recipient saw the private inbox label without the event title, responded, and the organizer saw the saved RSVP. The app reported email delivery unavailable.
- Compose installed the real signed Contacts provider in the same organization before preparing the final Calendar intent. The Registry bound `org.example.contacts.lookup` version `1.0.0`. Chromium created a contact through Contacts and added its suggestion through Calendar. Withdrawing the exact Contacts entitlement denied the suggestion request and preserved manual entry. An independently installed Contacts instance in another organization supplies no binding.
- Restricted K3s activated the same candidate through the private Helm Shell, with separately scoped workload credentials and a separate Calendar database. It reopened the fixture event after release replacement and passed the same authenticated organizer and recipient collaboration phase with Contacts and Mail absent.
- The live service fixture exercised the Increment 2 migration, recurrence and DST, existing sharing and group membership withdrawal, calendar-scoped free/busy, recipient and cross-organization authorization, all four RSVP states, replay, revision reset, cancellation and restart persistence. Audit recorded three attributed RSVP changes without recipient addresses.
- The Playwright bundle fixture exercised both attendee roles, autocomplete and binding withdrawal, working hours, scheduling assistance, due reminder display and dismissal, and existing calendar interactions. Migration 0007 passed the PostgreSQL storage fixture.

```sh
docker build -f components/calendar/Dockerfile -t fp-calendar-api:inc3-checked .
docker build --target browser -f components/calendar/Web.Dockerfile -t fp-calendar-browser:inc3-checked .
bash components/calendar/tests/run-storage.sh
CALENDAR_IMAGE=fp-calendar-api:inc3-checked \
  CALENDAR_AUTHORIZATION_IMAGE=fp-authorization:calendar-groups CALENDAR_UPGRADE_IMAGE=fp-calendar-api:inc2-groups \
  CALENDAR_TEST_SUBNET=198.18.234.0/24 CALENDAR_INCREMENT_TWO=1 CALENDAR_GROUP_TEST=1 \
  CALENDAR_INCREMENT_THREE=1 CALENDAR_MEASURE=1 CALENDAR_RECURRING_LOAD=1 \
  bash components/calendar/tests/run-service.sh
```

The signed tests ran `node /test/signed-browser.mjs collaboration` with two authenticated storage states and the recipient account ID in `/state/member-actor`. Measures used 6,600 normal events, 60 series and 10 cancelled occurrences plus smoke events. The direct service ran eight readers. The signed Shell ran eight readers and a concurrent writer for 30 seconds.

| Path | Completed operations | Read p50 / p95 / p99 | Resource sample |
|---|---|---|---|
| Direct HTTPS and Authorization | 3,129 reads, 471 matching rows | 74.5 / 108.3 / 126.9 ms | Calendar 5.684 MiB and PostgreSQL 107 MiB after the run |
| Signed Compose Shell | 1,075 reads and 66 writes, 472 matching rows | 206.1 / 297.1 / 326.6 ms | Calendar 5.344 MiB and 25.98% CPU, Shell 5.984 MiB and 11.33% CPU, PostgreSQL 280.8 MiB and 29.40% CPU during the run |
| Signed Helm Shell and Restricted K3s | 1,074 reads and 68 writes, 472 matching rows | 210.3 / 297.3 / 336.1 ms | Kubelet sampled working sets of 4,411,392 bytes for Calendar and 3,969,024 bytes for Shell after the run |

All runs had zero errors or mismatched reads. These were controlled AMD64 workloads.

This first collaborative scheduling qualification covered in-app RSVP and local reminders before the signed Mail integration below. Working hours are configured per account and organization in the current browser. Local reminders appear while Calendar is open. Production release remains open.

## Calendar and Mail scheduling interoperability

Calendar synchronized inward with approved baseline `e621a79`. The packaged `mail-scheduling.openapi.json` is byte-identical to the authoritative `0454686` artifact and the one in provider `54b93db`. Its SHA-256 is `af87fdbebfb365ec79209f0116837d1b2d5c594c27c1148864d132c1a6c8928b`. The provider worktree was accessed with read-only Git commands. The disposable signed fixture used the provider image `sha256:55bab487d0d3ee20c49d766be783bc9e8a7269dd821b7c0386e6911f684015f7` recorded by `813e47e`.

The Registry independently admitted the final Calendar `1.0.0-dev.7` candidate `sha256:adbf915b52b08f42f7a4a0b9a5f4cdc1cb162f5d52074421bd5b20b591356940` on Compose and Restricted K3s. The Calendar backend was `sha256:9421eca6523691ce9ede0df0a92418b428ef3d8383b6eeb81445867916c6eb8e`, and the module was `sha256:c8379a2ce14e1cce736499c90f1c791e49c1c18ba3ddea0ac29fe9e755c21cc8`. Each test organization contained all three signed applications and both optional bindings. Native sessions created a Contacts record, used it for Calendar attendee autocomplete, chose an authorized Mail sender, and submitted one invitation. Composer retries reused the original operation and submission IDs. The real TLS IMAP mailbox contained exactly one initial request, one event update and one cancellation for each test UID, including the replay checks. The messages contained a single attendee and withheld that recipient from the visible headers. Cancellations retained the UID, sequence, organizer and intended attendee and omitted current event times.

Separate native organizer and attendee sessions verified accepted, tentative and declined email replies on both adapters. Mail cached the example Inbox bodies before Calendar retrieved the claims. Calendar displayed the responses as unverified email. Storage tests covered successive and replayed cursor pages, organizer and account matching, sequence and timestamp rejection, recurrence identifier mismatch, and preserving event details and other attendee states. Calendar restart in Compose and Pod replacement under Restricted K3s preserved the event and operation state. Both Shells denied withdrawn Mail and Contacts permissions and kept manual calendar entry available. A different organization could not read the scheduling event. Separately withdrawing signed Contacts approval in Compose and signed Mail approval in K3s disabled the optional capabilities while manual Calendar entry stayed available.

The committed provider suite was rerun with `FP_TEST_MAIL_IMAGE=fp-mail-qual-mail:54b93db FP_TEST_AUTHORIZATION_IMAGE=fp-mail-qual-authorization:54b93db FP_TEST_GROUPS=1` and isolated test-network IPAM. It passed real SMTP faults, explicit resubmission, same-operation ambiguous recovery with confirmation, and backend restart. Calendar's Chromium fixture checks that dismissing the duplicate-risk confirmation sends no resubmission, and accepting sends `confirmPossibleDuplicate: true`. In the joint fixtures, an isolated relay either dropped the reply after SMTP DATA or issued one permanent recipient rejection before DATA. After an ambiguous outcome, the member declined resubmission once and then explicitly confirmed. After permanent rejection, a deliberate resubmission reused the same operation and succeeded. Both exact-final signed Shells passed both fault paths. Real IMAP verified two copies only after explicit ambiguity confirmation and one copy after permanent refusal and resubmission.

```sh
docker build -f components/calendar/Dockerfile -t fp-calendar-api:mail-privacy .
docker build --target browser -f components/calendar/Web.Dockerfile -t fp-calendar-browser:mail-guarded .
CALENDAR_IMAGE=fp-calendar-api:mail-privacy \
  CALENDAR_AUTHORIZATION_IMAGE=fp-authorization:calendar-groups CALENDAR_UPGRADE_IMAGE=fp-calendar-api:inc3-checked \
  CALENDAR_TEST_SUBNET=198.18.234.0/24 CALENDAR_INCREMENT_TWO=1 CALENDAR_GROUP_TEST=1 \
  CALENDAR_INCREMENT_THREE=1 CALENDAR_MAIL_TEST=1 bash components/calendar/tests/run-service.sh
```

The signed browser fixture is `components/calendar/tests/mail-signed.mjs`. Its `send`, `respond` and `updates` phases require a disposable Shell, the organizer's native browser session and the independently authorized recipient fixture. It resolves invitations by event UID and asks Mail to sync and materialize real Inbox replies. `CALENDAR_MAIL_FAULT=1` exercises SMTP duplicate-risk recovery with the one-shot fault relay. Both isolated deployments used synthetic mailboxes. Main and persistent owner-dev were untouched.

### Unified owner-dev integration

Integration commit `a21b6d5` incorporates the exact Calendar qualification
`e04bd1b`, authoritative Mail contract `0454686`, provider `54b93db`, and
provider evidence `813e47e`, starting from approved baseline `e621a79`. Both
application trees match their qualified commits. The Calendar and Mail OpenAPI
files remain byte-identical. The persistent Registry already had a different
Mail `1.0.0-dev.2` release. Mail is deployed as `1.0.0-dev.3` with the same
qualified image, frontend and contract bytes and the admitted owner-dev
publisher signature. Normalizing the deployed Mail manifest to version
`1.0.0-dev.2` yielded the exact qualified unsigned candidate digest
`sha256:5d3618b444dca92f8b7c8d318e9b1b836e134900f646fcc10448aaf89ea46350`.

| Unified owner-dev release | Signed candidate |
| --- | --- |
| Calendar `1.0.0-dev.7` | `sha256:adbf915b52b08f42f7a4a0b9a5f4cdc1cb162f5d52074421bd5b20b591356940` |
| Mail `1.0.0-dev.3` | `sha256:afcc36a990d776b569ad5467a2536d5ec26abfa9a8735632ea41aa67cff742b2` |

Before rollout, the operator verified signed candidates and recovery packages
and retained private PostgreSQL and runtime configuration backups. Calendar
migrations 0007 and 0008 and Mail migration 0007 succeeded against the existing
application-owned databases. The original separate Mail organization retained
its existing dev.2 release and schema. All four unified releases used the
retained-data lifecycle and activated with fresh exact-fence credentials at
organization generation 54. The existing Contacts and Documents releases
were reactivated first. Mail resolved Contacts lookup, and Calendar resolved
both Contacts lookup and Mail scheduling. Canonical `owner-dev.sh start`
reconciled the unified and original workloads. Both Shell listeners remained
on loopback. The original PostgreSQL container, cluster identifier and named
volume were verified unchanged.

Two temporary native identities signed in to the running Shell. The organizer
created a Contact and used autocomplete in both Calendar and Mail. Calendar
selected the organizer’s authorized Mail account, submitted an invitation, and
returned the existing submission on replay. A separate recipient with only the
Mail route grant opened the real invitation and used **Accept**, **Maybe** and
**Decline**. Each reply arrived in the organizer’s Mail Inbox and appeared
in Calendar with
unverified email provenance. The organizer sent an update and a cancellation.
An independent TLS IMAP check counted exactly one initial invitation, one
update and one cancellation for the event’s UID and verified blind envelope
recipients.

In a separate owner-dev check, Calendar queued a message after the synthetic
service withdrew a disposable sender login. The real SMTP outcome was
`failed` with `AUTHENTICATION_FAILED`. Calendar showed the error and offered
**Resubmit**. Explicit resubmission reused the same operation and submission
IDs and failed again while the synthetic login remained withdrawn. The
existing mailboxes and their credentials were preserved. Ambiguous
acknowledgement recovery and successful deliberate resubmission after
transport recovery were verified in the isolated signed Compose and
Restricted K3s runs above.

The same organizer session was denied cross-organization access to all four
application routes. With that session’s Contacts and Mail permissions
withdrawn, the relevant routes were denied and Calendar saved an event with a
manually entered attendee. The original grants were restored and both
temporary identities were disabled and unlinked. A post-rollout comparison
against the backup verified equivalent organization policies and preserved 23 address
books, seven contacts, five Calendar events, 45 Documents with 79 revisions,
four connected Mail accounts across both databases, 67 native credential
records and 20 connected-device credentials. Mail background sync bookkeeping
and authentication-use timestamps were excluded from the row comparisons.
Synthetic verification messages were kept in the internal test mailbox.

[Owner walkthrough](../components/deploy/owner-dev.md#review-email-invitations)

Production release remains blocked. Track ARM64 and supported-device release
verification, manual assistive technology and wider workload review, security
and recovery qualification, real-provider scheduling and authenticated mail
interoperability, and instrumented production delivery and revocation. Calendar
Increment 4 still owns external ICS subscriptions, import and export, CalDAV
and external-client testing. Google and Outlook migration and enterprise
resource booking remain separate follow-up work. The private exact-fence
credential provisioning and test-only mail service remain development
fixtures.

## Increment 4 interoperability candidate

The development baseline is `bad90df`. Platform changes to reuse the
connected-device lifecycle are separately reviewable at `d429d05`.
The owner-dev deployment and local main are outside this qualification.
The signed application now requests the existing application-input
projection for an explicit subscription egress profile. An empty destination
list disables subscription egress.

The Calendar candidate adds scoped scheduling preferences, ICS preview and
atomic commit, ICS export, approved HTTPS subscriptions, device configuration,
and CalDAV discovery, reports, and conditional writes on owned calendars. Received Mail invitations reuse
the current authenticated Mail inbox and RSVP routes. Calendar offers to
import a matching calendar attachment using the existing Mail attachment
route. A synthetic multipart invitation parsed with Mail’s pinned dependency
confirmed that inline `text/calendar` is included in its attachment iterator.


Durable background reminders need a qualified shared notification capability.
The current baseline supplies no qualified shared reminder transport. Calendar
continues its local reminders while the workspace is open. Native Google and
Microsoft account migration and enterprise resource booking remain separate.

### Isolated verification completed

- The Calendar service suite passed real PostgreSQL migration from the signed
  Increment 3 schema, mTLS Authorization, event and preference persistence
  across restart, platform Audit, sharing and group withdrawal, recurrence,
  Mail scheduling regressions, ICS round trip and stale conflicts, approved
  TLS subscription refresh and redirect denial, and direct CalDAV discovery,
  scope and ETag checks. CalDAV protocol tests use the fixture authority's
  delegated proof and do not qualify device enrollment through the Shell.
- The Registry’s offline verifier admitted Calendar `1.0.0-dev.8` as candidate
  `sha256:bb8bb48f27cdbb83de7b3e122506f7d0c4a0306f263f555223a2a3a357f7a44c`
  with an isolated publisher and the built OCI, frontend and contract bytes.
  The storage suite and an additional ICS round trip with a New York
  `VTIMEZONE` definition passed.
- The Docker browser target passed Svelte type checking and the Calendar
  Chromium fixture, including preference submission and the existing Mail and
  Contacts interactions. The recipient UI fixture checked a Mail inbox list,
  RSVP request and import of the matching complete calendar part. Its Mail
  HTTP endpoints are simulated in the browser test.
- The shared Registry and Gateway TLS regression passed with the current
  Registry and controller images, the new Gateway and Identity, and
  disposable PostgreSQL. A run against the older Registry stopped at the
  missing workload input projection fields.
- The representative recurrence run used 6,600 synthetic events, 60 series
  and 10 exceptions. Eight HTTPS clients completed 3,558 reads in 30 seconds,
  each with 471 matching results and zero mismatches. Latency was
  66.0/94.5/109.6 ms at p50/p95/p99 with 138.2 ms maximum. The post-run
  memory snapshot was 5.91 MiB for Calendar and 106.1 MiB for PostgreSQL.
  The snapshot is not a sustained CPU or peak memory measurement.

Representative commands used the pinned component Dockerfiles and the
Calendar test runner with distinct isolated network ranges.

```sh
docker build -f components/calendar/Dockerfile -t fp-calendar-api:inc4-candidate .
docker build --target browser -f components/calendar/Web.Dockerfile -t fp-calendar-browser:inc4-combined .
CALENDAR_IMAGE=fp-calendar-api:inc4-candidate CALENDAR_AUTHORIZATION_IMAGE=fp-authorization:calendar-groups \
  CALENDAR_UPGRADE_IMAGE=fp-calendar-api:mail-privacy CALENDAR_INCREMENT_TWO=1 CALENDAR_GROUP_TEST=1 \
  CALENDAR_INCREMENT_THREE=1 CALENDAR_MAIL_TEST=1 CALENDAR_INTERCHANGE_TEST=1 \
  CALENDAR_SUBSCRIPTION_TEST=1 CALENDAR_DAV_TEST=1 CALENDAR_TEST_SUBNET=198.18.239.0/24 \
  bash components/calendar/tests/run-service.sh
CALENDAR_IMAGE=fp-calendar-api:inc4-candidate CALENDAR_AUTHORIZATION_IMAGE=fp-authorization:calendar-groups \
  CALENDAR_MEASURE=1 CALENDAR_RECURRING_LOAD=1 CALENDAR_TEST_SUBNET=198.18.242.0/24 \
  bash components/calendar/tests/run-service.sh
```

### Signed device, invitation and Thunderbird verification

Calendar `1.0.0-dev.10` was admitted and activated in the disposable
`fp-caldav-interop` fixture using candidate
`sha256:6ee4d7e1b81836a9fe574e0b9584181aec59363c42c907df53e98a1db399bc77`.
The fixture used the standard retained uninstall and fresh admission lifecycle
to replace the previous development artifact. Registry explicitly requires
recovery for a stateful application upgrade. Coordinated integration must
preserve Calendar’s database and use the supported migration and lifecycle
procedure.

The authenticated Compose Shell enrolled a device for the Personal calendar
after password and fresh authenticator reauthentication. A separate client
used only the device credential to discover the calendar, create an event,
update it conditionally and receive HTTP 412 for a stale ETag. The Gateway
rejected the Calendar credential on CardDAV. After Shell revocation, the
next CalDAV request returned HTTP 401.

The same signed artifact activated on Restricted K3s with fresh workload
credentials. The authenticated Shell enrolled a Personal device. The device
discovered the collection, created and updated an event, and received HTTP
412 on a stale write. Shell revocation denied the next CalDAV request with
HTTP 401. CardDAV was disabled in this fixture.

Thunderbird 153.8.0esr on Linux connected directly to the signed Compose
Gateway with the same scoped device credential and the fixture’s trusted CA.
Thunderbird downloaded an existing event into its calendar cache, created a
timed event, changed its title and deleted it over CalDAV. The test exercised
the actual Thunderbird CalDAV provider through Marionette. Earlier trials
used a delegated test adapter and exposed malformed discovery XML. The direct
protocol fixture now parses the full XML response on every HTTP 207.

A separate recipient signed into the Compose Shell, connected a synthetic Mail
account, and imported an actual invitation from the signed Mail provider at
`54b93db`. The recipient accepted from Calendar. The organizer retrieved
the response through Mail and Calendar applied it with unverified email
provenance. This passed again after activation of Calendar dev.10.

The final isolated service suite passed the migration from Increment 3, Audit,
scope and tenant denial, sharing withdrawal, privacy redaction, recurrence,
Mail scheduling, ICS import/export, subscriptions and CalDAV. Two concurrent
writes using the same ETag produced one success and one stale precondition.
A native edit invalidated an existing device ETag. The 30-second populated
recurrence rerun completed 3,310 reads with 471 matching events per response
and zero mismatches. Latency was 70.4/102.8/124.3 ms at p50/p95/p99 with
184.9 ms maximum. The post-run memory snapshot was 5.83 MiB for Calendar
and 107.5 MiB for PostgreSQL.

### Shared-calendar CalDAV writes (`1.0.0-dev.14` source)

`bash tools/distribution/qualify-ci.sh service calendar` ran
`components/calendar/tests/run-service.sh` on GitHub CI with
`CALENDAR_INCREMENT_TWO`, `CALENDAR_GROUP_TEST`, `CALENDAR_INCREMENT_THREE`,
`CALENDAR_MAIL_TEST`, `CALENDAR_INTERCHANGE_TEST`, `CALENDAR_SUBSCRIPTION_TEST`
and `CALENDAR_DAV_TEST` set, against real PostgreSQL, Authorization and Audit
([run](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48507516997/job/149017066166)). It reported 25 PASS lines and the 5 Rust unit tests passed. The
new fixtures verified:

- Ungranted, Availability, Limited and Full actors are denied PUT and DELETE and the event is unchanged.
- Editor create, conditional update and delete are stored under the calendar owner, and stale ETags return 412.
- Non-owner creates must use default visibility and have no attendees. Non-owner updates keep the owner's visibility.
- Editors cannot replace or delete events with attendees, reminders, a private exception or private details.
- Concurrent owner and editor PUTs with one ETag give exactly one 204 and one 412.
- Manager can create, update and delete.
- Direct revocation, cross-organization and unscoped writes are denied on the next request.
- A group-derived Editor can write, and withdrawing group membership denies the next write.
- `write` is advertised to Owner, Manager and Editor only, and not on subscription calendars.
- Platform Audit records the editor as `actorId` for the CalDAV create, update and delete.

The release is not yet signed or deployed. Signed Compose and Restricted K3s
qualification of shared writes remains open.

### Remaining qualification

Apple Calendar and DAVx5 remain unqualified. macOS and Android client
environments were unavailable. Durable background reminders depend on a
qualified shared notification capability. Production release remains blocked.

### Persistent owner-dev integration

Calendar Increment 4 was integrated at `ae077f7` from approved main
`aef1fe4`, including the deployed Spreadsheets release. The exact Calendar
`1.0.0-dev.10` candidate
`sha256:6ee4d7e1b81836a9fe574e0b9584181aec59363c42c907df53e98a1db399bc77`
was signed with the admitted owner-dev publisher. Registry verification
confirmed the candidate before rollout and confirmed eligibility after
activation. Calendar migrations 0009–0012 and Identity migration 0015 ran
on their existing databases. The operator took private PostgreSQL and
configuration backups, then used retained-data uninstall and fresh
admission for the five unified workloads at one Registry generation.
Only Calendar changed application version. All workloads retained their
application inputs and received fresh exact-fence workload credentials.

The existing PostgreSQL container, cluster and named volume were preserved.
The app and administration Shell listeners remained bound to loopback at
ports 18443 and 18444. The pre-rollout database held 13 Calendar event rows,
including one recurring series. The preservation check compared existing
events, recurrence overrides, sharing grants, contacts, documents, mail
accounts, workbooks, account and device credential records and organization
policies against the backup.

Two temporary identities signed into the live Shell. One opened Contacts,
Calendar, Documents, Mail and Spreadsheets and successfully used each
protected application route. Cross-organization Calendar access was denied.
A private recurring ICS file with an exception passed preview without a
write, import, download and isolation from the other account. The connected
device passed discovery, authorized create/read/update/delete, stale ETag
rejection and immediate revocation. A CalDAV credential was rejected on the
CardDAV route. Calendar subscriptions received the operator’s empty approved
destination list and showed external subscriptions unavailable. The isolated
qualification above covered fetching an approved TLS source and denying
unapproved destinations and redirects.

A separate authenticated browser run verified Contacts autocomplete in Calendar and Mail.
A synthetic recipient imported a delivered invitation into Calendar and
accepted it from Calendar. Mail carried the RSVP back to the organizer,
who saw the accepted status with unverified email provenance. Temporary
authorization grants were restored, and test accounts were disabled and
unlinked.

Open [Calendar in owner-dev](https://fp-app.localhost:18443/apps/owner-contacts/org.example.calendar).
The private controlled deployment retains the existing manual signing and
exact-fence credential procedure. Calendar feature development is frozen
following integration. Production release remains blocked.
