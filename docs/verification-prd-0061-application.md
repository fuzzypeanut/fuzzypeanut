# PRD 0061 application gates

Sustained Office collaboration and shared-calendar CalDAV writes, run from 2026-12-27 on AMD64 with
`tools/installer/tests/foundation-applications.sh`. Each target was a fresh seven-application signed installation:
Compose, and a single-node K3s with Restricted admission.

The images are the applications pinned in `compat/suite.json` (Calendar `186f559`, Contacts `b7e5032`, Files `bf5b64c`,
Mail `96942a4`), except the three editors, which had these fixes, not pinned at the time of the runs:
[Documents #9](https://github.com/fuzzypeanut/documents/pull/9) at `fd1da74`,
[Spreadsheets #10](https://github.com/fuzzypeanut/spreadsheets/pull/10) at `315e1d8` and
[Presentations #9](https://github.com/fuzzypeanut/presentations/pull/9) at `d5c2561`. Changes merged into those branches
later, such as personal settings (PRD 0071), were not part of the runs.

On 2026-12-30 the Office and presenter tests passed on both targets with the editors pinned on that day (Documents `4db149f`,
Spreadsheets `eea6bb0`, Presentations `d940005`). 1.0.0 pins newer versions of all three, so these runs do not count for
gate G-5: that needs the [full load on the release candidate itself](releases/README.md#the-office-test-at-full-load-g-5).
Their results come first in the two sections below. The earlier runs
follow, because they show which defects were found.

## Shared-calendar CalDAV writes

**Passed on both targets on 2026-12-28.** The hosted `clean-install` (signed Compose) and `helm` (Restricted K3s) jobs ran
these checks for pull request #264 at `6cfce64` ([run](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/52298299671); output:
[Compose](evidence/prd-0061-application/caldav-compose.txt), [K3s](evidence/prd-0061-application/caldav-k3s.txt)). GitHub
tests the pull request merged into main as it was then. The jobs run on each change. Local runs on 2026-12-27 passed too,
on uncommitted platform changes.

Checked through the Gateway, with connected-device passwords of six members:

- No grant, Availability, Limited and Full cannot create, update or delete, and the stored event is unchanged.
- An Editor creates, updates and deletes. A write without `If-Match` gets 428 and a stale one 412.
- An Editor cannot set visibility, invite attendees, or replace or delete events with attendees or private details.
- In five races between the owner and an Editor with one ETag, exactly one write committed.
- A Manager creates, updates and deletes.
- A withdrawn grant, a device whose scope excludes the calendar, and a member removed from a granted group are refused on
  the next write.
- Platform Audit names the member who made each write.

## Sustained Office collaboration

**Load (provisional).** The PRDs give no figures. All three editors run at once, each with six signed-in members in
separate browsers, for 300 seconds. Every editor makes one edit about every two seconds. Six members on one file is twice
the earlier three-browser Documents measurement, and eighteen open editors is a busy small organization on one host. The
files are a 480-paragraph document of about 1.1 MB, a 60,000-cell ledger with 24,000 formulas, and a deck of 100 slides
with 600 objects. One workbook may have up to 450,000 cells; a run with 400,053 follows below. Spreadsheets has five editors and one viewer.

**Disturbances.** Every editor loses the application's route once for 9.5 seconds and edits meanwhile. At half time all
three application workloads restart together. Afterwards they are replaced again and every file is reopened.

**Pass condition.** The final content is in storage and every edit reaches every watching member. The edits made while disconnected
arrive without further input. When the Shell reloads a page, each edit that was not saved is in the local draft. The draft
key survives the restarts. PostgreSQL does not crash.

**Result: passed on both targets on 2026-12-30 with the editors pinned on that day**, one fresh installation each, on a development host
with 16 logical processors (output: [Compose](evidence/prd-0061-application/office-presenter-compose.txt),
[K3s](evidence/prd-0061-application/office-presenter-k3s.txt)). No edit was lost, and no page was loaded again. After the
workloads were replaced once more, every file opened with its final content.

| Target, application | Edits | Edit to peer, connected: p50 / p95 / p99 | Around the restart: p50 / p95 / p99 | Return after a disconnection |
| --- | --- | --- | --- | --- |
| Compose, Documents | 854 | 1.2 / 4.3 / 6.9 s | 1.2 / 3.4 / 5.3 s | 6.5 to 8.8 s |
| Compose, Spreadsheets | 704 | 2.0 / 4.2 / 5.9 s | 2.0 / 4.0 / 6.2 s | 7.5 to 13.3 s |
| Compose, Presentations | 837 | 2.9 / 8.7 / 12.1 s | 2.4 / 5.1 / 7.1 s | 11.0 to 15.3 s |
| K3s, Documents | 858 | 0.8 / 1.8 / 2.9 s | 0.7 / 1.2 / 1.5 s | 6.0 to 7.3 s |
| K3s, Spreadsheets | 707 | 1.7 / 2.4 / 3.2 s | 1.7 / 2.1 / 2.2 s | 9.0 to 10.3 s |
| K3s, Presentations | 849 | 2.2 / 4.2 / 5.6 s | 2.5 / 4.2 / 4.6 s | 9.0 to 10.8 s |

PostgreSQL used 597 CPU-seconds and at most 1,677 MiB with cache on Compose, and 584 CPU-seconds and 751 MiB on K3s. The
highest load average was 31 and 20. On Compose the first minutes followed other work on the host, so its figures are not a
comparison of the two targets.

**Large workbook: passed on Compose on 2026-12-30** ([output](evidence/prd-0061-application/office-large-workbook-compose.txt)).
Spreadsheets alone, with six members, five of them editing, in a workbook of 400,053 cells and 150,037 formulas (16.4 MB).
It follows the application's own "Large dataset" example: 50,000 rows of transactions and a second sheet with 20 `SUMIFS`,
`SUMIF` and `COUNTIF` over whole columns. Five rows depend on the members' counters, so typing one changes the summary.

| Measurement | Result |
| --- | --- |
| Open for all six members | 8.6 s |
| Edits | 684 in 302 s, none lost, no page loaded again |
| Edit to peer, connected: p50 / p95 / p99 | 4.7 / 16.7 / 22.6 s |
| Around the restart: p50 / p95 / p99 | 8.4 / 20.7 / 23.5 s |
| Return after a disconnection | 13.5 to 26.5 s |
| Peak memory | Spreadsheets service 107 MiB, PostgreSQL 2,035 MiB with cache (limit 2.5 GiB), one browser page 620 MiB of JavaScript memory at the end |
| Database growth | 160 MB |

So a workbook of this size works with several editors at once, but changes reach the others in seconds, not at once. The test
checks the members' cells, not the results in the summary. K3s was not run with this size, nor were the other two editors at
the same time. The test script for this run is `c8712ec` on the branch `test/large-workbook` (`FP_SUSTAIN_ROWS=50000`).

**What ran.** The code of [platform #315](https://github.com/fuzzypeanut/fuzzypeanut/pull/315) at `eed06de`, with the test script of
`75e3566`. The runs began before that commit existed, from a local one with the same components, pins and installer; a
comparison showed no other difference than that script, one browser test and the API description in `contracts/shell`. The
images are those that GitHub built, Shell and Gateway for #314 (run 52614193395) and all others for #315 (run 52640985545).

**At full load this step has not passed on GitHub's hosted runner.** With the code of that day (main `bda00a5`) it failed there on both targets on
2026-12-30, in [run 52691731431](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/52691731431). No edit was lost, and the presenter windows did not run.

- **Restricted K3s** ([job](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/52691731431/job/163080915192)): 626 page reloads in 322 to 330 s, 207, 209 and 210 in Documents, Spreadsheets
  and Presentations. Only 3 of 6, 3 of 5 and none of 6 editors came to their edit while disconnected, and five of these
  edits were not delivered within 45 s. The tests of the three replicas and of the restarted node, earlier in the same job,
  passed.
- **Compose** ([job](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/52691731431/job/163080915161)): 40 page reloads, 29, 8 and 3. Documents and Spreadsheets passed. In Presentations two edits made while
  disconnected were delivered after 49 and 58 s, with a limit of 45 s.

**The most likely cause is too few processors.** Nothing was measured on the runner itself; this is concluded from a reproduction on the
development host ([figures](evidence/prd-0061-application/office-processors.txt)). The runner has about four, for the servers and the 18 browsers. When the servers are fully busy, the Shell gets no answer to its question about the applications
within 1.8 s and loads the page again, and loading pages is more work. K3s suffers more than Compose in this test. The main
reason seems to be that Docker gives the whole K3s node the same share of the processors as the one container of browsers. On four
processors the step failed twice on K3s, with about 400 reloads in each application that gave a figure. One run in which the node had
a share like that of the Compose services passed with 4 reloads, but narrowly: one editor was back only 42.6 s after the
disconnection, with a limit of 45 s.
`kubectl port-forward`, through which the test reaches K3s, is not the cause. GitHub therefore runs this step at reduced load, and
the full load runs [outside GitHub](releases/README.md#the-office-test-at-full-load-g-5).

**How many processors the editors need.** Measured on 2026-12-30 with Documents `4db149f`, Spreadsheets `eea6bb0` and
Presentations `d940005`, which are older than the versions in 1.0.0. With only the servers limited, and the browsers on other
processors as with members on their own computers:

- **4 processors, 18 people at once** (17 editing, one watching): passed in three runs on Compose, with 1, 2 and 1 reloads, all
  during the restart of the applications. On Restricted K3s it passed in three runs without a reload; there the browsers
  reached the Shells through a port of the node, with a change of the test script that is not in the repository. No edit was lost. The servers used 3.6 to 3.7 of the 4
  processors, so there is no reserve. Documents
  also worked close to its own limit of 0.25 processor, which more processors do not raise.
- **2 processors, 7 people at once** (6 editing, one watching): passed in one run on Compose without a reload; 1.1 of 2 processors used.
- **2 processors, 18 people: failed** in one run on Compose: 1,585 reloads, and Presentations opened after 78 s. **At the end six
  edits were not on the server.** None had been confirmed to the member as saved. Five were in the local draft in the browser. One was in
  the draft file that the member had downloaded before discarding the draft in the browser. So they could still be recovered, but a person would have
  had to restore them or enter them again.

An earlier run of GitHub, 52640985545, tested #315 with a change of the Shell that was then taken out, and failed on both targets
in this step. On K3s and on Compose no edit was lost in Documents and Spreadsheets. Presentations gave no result: its page did
not open within 90 seconds on either target. On four processors of the development host, servers and browsers together, that Shell loaded
its pages again 326 and 307 times, and the test failed twice. The Shell of 1.0 did so 19 and 5 times. Edits
reached the other members after 3 to 7 s (median) and after up to 66 s, and none was lost. Its first run passed. The second
failed because one edit made while disconnected needed 56 s to arrive, and the test allows 45 s ([figures](evidence/prd-0061-application/office-four-processors.txt)).

### Earlier runs

**Passed on both targets with the unmerged editor commits, and later on Compose with all but the last fix**
([below](#lost-edits-after-the-first-passes)).

What the runs show:

- Every watching member saw each edit or a newer one by the same editor.
- Documents keeps every edit, so storage was checked for all of them, once each.
- Edits in Spreadsheets and Presentations overwrite earlier ones. There storage was checked for the counter and the newest
  19 formulas of each editor, and for the newest text of each editor. A repeated edit would leave no trace.
- A page reload interrupted no edit while it was being typed. The harness counts such edits separately and enters them again.
- Restored Presentations drafts were not checked against other members' edits. The harness now does so.

| Target, application | Edits | Edit to peer, connected: p50 / p95 / p99 | Around the restart: p50 / p95 / p99 | Return after a disconnection | Page reloads | Edits continued from the draft |
| --- | --- | --- | --- | --- | --- | --- |
| Compose, Documents | 857 | 1.0 / 2.4 / 3.6 s | 1.0 / 2.8 / 3.7 s | 6.3 to 6.8 s | 1 | 0 |
| Compose, Spreadsheets | 692 | 2.8 / 7.8 / 11.3 s | 3.1 / 6.4 / 7.4 s | 8.3 to 24.1 s | 2 | 1 |
| Compose, Presentations | 836 | 2.4 / 5.3 / 7.5 s | 2.4 / 6.0 / 7.5 s | 7.8 to 13.0 s | 5 | 4 |
| K3s, Documents | 856 | 0.8 / 1.9 / 2.3 s | 1.1 / 1.7 / 1.8 s | 6.5 to 7.5 s | 1 | 0 |
| K3s, Spreadsheets | 696 | 2.4 / 6.0 / 10.0 s | 2.6 / 6.7 / 7.1 s | 9.0 to 14.3 s | 4 | 2 |
| K3s, Presentations | 848 | 1.9 / 3.5 / 4.5 s | 1.8 / 3.4 / 3.5 s | 9.0 to 10.5 s | 1 | 1 |

"Return" is from the end of the disconnection until every watching member saw the edit made during it.

| Resource | Compose | K3s |
| --- | --- | --- |
| PostgreSQL CPU, peak memory with cache | 478 s, 1,536 MiB | 465 s, 1,033 MiB |
| Documents CPU, peak memory | 77 s, 26 MiB | 76 s, 27 MiB |
| Spreadsheets CPU, peak memory | 108 s, 89 MiB | 115 s, 87 MiB |
| Presentations CPU, peak memory | 17 s, 7 MiB | 15 s, 7 MiB |
| Database growth: Documents, Spreadsheets, Presentations | 714, 25, 2 MB | 743, 29, 2 MB |
| Highest host load (16 cores, shared) | 22 | 19 |

Earlier runs failed and led to the fixes below. After those fixes, each target passed on its first run.

### Lost edits after the first passes

Five later Compose runs failed. The cause of each edit that the gate reported as lost or missing:

| Run | Edit | Cause |
| --- | --- | --- |
| Host load 53, 112 page reloads | Spreadsheets, one edit | Harness error. It was typed in the new page, 6.8 s after the reload, and the editor was still saving it. |
| Same run | Presentations, one edit typed 61 ms before the reload | **Not explained with certainty.** It was never saved, and no draft offered afterwards had it. The member had just continued from a draft, so either Presentations defect in this table would explain it. So would a page replaced between the edit and its draft write. That run did not record which. |
| Host load 31 | Spreadsheets, eight edits of one member | Harness error, inferred. The page was replaced while the member typed the next counter. The editor puts the text of an open cell in the draft, and the harness took a half-typed counter for the absence of all earlier edits. That run did not record the draft; a later one shows such half-typed text in a draft. |
| Same installation, second run | Presentations, one edit | Defect, reproduced. After "Restore local draft" the editor ignored every edit until another member's change arrived. |
| With all fixes below, repeated on one installation, 43 page reloads | Documents, three edits of one member | Harness error. A click that waited during the reload typed the next edit in the new page before the member had seen the draft. The next edit was saved, and the harness then took the three before it for saved too. No stored revision ever had them. Their draft was written after the last one and never deleted. |
| Repeated with that harness error fixed. Started at load 10, other work took the host to 64 | Documents, one edit reported as acknowledged and then gone | Harness error. The page was replaced before the answer could be read, and the harness counted it as accepted. Documents also answers a refused push with status 200. Another member's save had just taken that revision, no stored revision ever had the edit, and it continued from the draft. |
| Same run | Presentations, one edit | Defect, reproduced. The edit was in its draft, which was never deleted. Another member had saved since, so "Restore local draft" did nothing, and the editor did not show "Download local draft" instead. |

In the four runs that recorded it, no edit that the server had accepted was missing. The harness now records when the server acknowledged each edit, the save status, every draft write and what each offered draft held, and fails if an acknowledged edit is missing.

**With these fixes, a fresh Compose installation passed** (Documents `4328415`, Spreadsheets `c4e8094`, Presentations `142847a`, before the last fix in
Presentations `0a5adca`; host load 6 at the start and 22 at most): 855, 683 and 821 edits, 14 page reloads, 18 unsaved edits continued from the
draft, none lost or interrupted. Every edit had a draft write.

The last run in the table found a defect but cannot qualify the gate, because the host was overloaded: 279 page reloads. The
Presentations service left two edits, each typed last by its member, unstored at the end. The Spreadsheets service still answered 503 at the end, and ten cells typed last were not stored within 60
seconds. The server had acknowledged none of them. The gate needs a host without other work for about 15 minutes per target.

## Presenter and audience windows

PRD 0016 left open: signed-in presenter and audience windows, reconnect and session expiry through the Shell.

**Result: all eleven cases passed on Compose and on Restricted K3s on 2026-12-30** with Presentations `d940005`, pinned on that day, in
the runs described [above](#sustained-office-collaboration). Time until each window had closed, presenter / audience:

| Case | Compose | K3s |
| --- | --- | --- |
| P5 Network lost | 0.8 / 1.5 s | 0.8 / 1.8 s |
| P6 Sign-out in another tab | 0.3 / 0.5 s | 0.3 / 0.5 s |
| P7 Session expired | 0.5 / 0.7 s | 0.2 / 0.7 s |
| P8 Sessions revoked by an administrator's authenticator reset | 0.5 / 0.5 s | 0.5 / 0.3 s |
| P9 Application access withdrawn | 1.0 / 1.0 s | 0.5 / 0.3 s |
| P10 Share withdrawn during a viewer's show | 0.3 / 1.0 s | 1.3 / 1.0 s |

The first complete run was on 2026-12-28 on local AMD64 Compose with `FP_TEST_PHASES=presenter`, one fresh installation, and
Presentations `579f24b` ([Presentations #14](https://github.com/fuzzypeanut/presentations/pull/14)) in place of the commit
pinned then. The table of cases below describes it.

**Pass condition.** Both windows show the same slide, animation step and black screen. After the end of access both drop the
presentation within five seconds of the change ([PRD 0002](../prds/Done/0002-identity-authorization-audit.md)), do not show it
again, and cannot read or change it.

| Case | Result |
| --- | --- |
| P1 Next, animation steps, back, a skipped slide, jump, black screen, end, and control from the audience window | Passed |
| P2 Reload of either window, and an audience window closed and opened again | Passed. The same slide, step and black screen return. |
| P3 Presentations unreachable for eight seconds, then its workload restarted | Passed. The show ran on. |
| P4 Five network interruptions of 0.4 seconds | Passed |
| P5 Network lost | Both windows closed after 1.6 s. The show was started again when the network was back. |
| P6 Sign-out in another tab | Presenter 0.5 s, audience 0.6 s |
| P7 Session expired | 1.0 s and 0.7 s |
| P8 Sessions revoked by an administrator's authenticator reset | 0.3 s and less than 0.1 s |
| P9 Application access withdrawn | 0.3 s and 0.8 s |
| P10 Share withdrawn during a viewer's show | 0.3 s and 1.3 s |
| P11 The audience window's address opened by another member, and for another organization | Passed. Neither received a message or could control the show. Another member sees the presentation only with a share. |

In P6 to P10, reads and a write from the windows left open were refused. After P6 and P7 the member signed in again, restored
the edit that had not reached the service, and started the show again. Expiry was set in Identity's database, because a
session lasts longer than a test.

The windows talk over a `BroadcastChannel` with a random name for each show. Browsers deliver it only within one origin and
one browser profile. Messages name the presentation, slide and step and have no content.

P3 failed once on an earlier installation without the reload fix: during the restart the presenter window went back to
the editor, most likely because the Shell reloaded the page on the busy host. A reloaded presenter window now continues
its show. The final run had no such reload, so P2 and the simulated test show this, not P3.

## Defects found and fixed

| Defect | Fix |
| --- | --- |
| The kernel killed PostgreSQL at its 768 MiB limit (512 MiB in the `fuzzypeanut` chart). All services were away until it recovered. The load needs about 860 MiB. | 1.5 GiB on Compose and in both charts, later raised to 2.5 GiB for the largest workbooks that Spreadsheets accepts |
| PostgreSQL planned the Registry's serving views again for each use, 30 to 70 ms of planning for 1 to 2 ms of work. With one CPU, Shell refreshes missed their 1.8 s limit and pages reloaded, 33 to 44 times per application in 90 seconds. | Generic plans, four Registry connections, a narrower route lookup, two CPUs |
| One failed request for an application's frontend left "The application could not be loaded." until the member reloaded the page. | The Shell repeats it while the service is away |
| Presentations offered to restore a draft that lacked another member's saved change, which took that change back (found in review). | Such a draft can only be downloaded |
| Presentations ignored edits after "Restore local draft" until another member's change arrived. They were not shown, saved or put in the draft. | The restored copy can be edited at once |
| Presentations kept showing "Restore local draft" after another member had saved. The button did nothing and the download was missing. | The offer changes to the download |
| A failed draft write was dropped, only the newest draft was offered, and Presentations deleted the draft when access ended (found in review). | The write is repeated, older drafts follow, and the draft stays |
| Spreadsheets kept no drafts after edit access was withdrawn and returned. | Drafts continue |
| The Shell reloaded the page without waiting for the draft of the last edit. | It waits for the editor to close, up to one second |
| A Presentations audience window never asked the service again. It kept showing a presentation after its share was withdrawn, and did not show members' changes. | It checks its access and reads changes about every second |
| After a reload of the presenter window the show was over there, and the audience window stayed on its last slide. | The show continues in both |
| A reopened audience window did not take over a black screen, a black screen or link used in the audience window changed only that window, and one opened while the service was away stayed empty. | The presenter window decides for both, and the audience window waits for the service |
| Going back during an animation left the object visible in that window. | The object is hidden again |
| Local drafts never worked: nothing provisions `draftKey`. | Each editor's migration creates a key in its own database |
| An editor opened during an outage stayed empty. | It keeps loading until the service is back |
| Presentations and Spreadsheets refused or lost concurrent changes to different objects. In Presentations a late update could stop all further saves. | Merging and catch-up in the editors |
| Documents showed "Offline" when both apply slots were taken. | The service waits up to two seconds for a slot |

## Provisional decisions

- The load above.
- Draft keys are in the application's own database, readable only by its runtime role. A provisioned `draftKey` still takes
  precedence.

- Without the network, both presenter windows close even if the presentation is loaded. The Shell cannot confirm the
  member's access then, and PRD 0002 requires it to fail closed. Interruptions of about half a second are bridged.
- When the session ends, the show ends at once, without a grace period. After signing in again, the member starts it
  again and opens the audience window from it.

## Remaining limits

- The encrypted draft is written just after each edit, within 0.1 s for 99 of 100 edits and 0.5 s at most in the two runs that measured it (4,477 edits). A
  crash of the browser in that time loses the edit. The Shell waits for the write, up to one second, before it reloads a page, also at sign-out. Browser
  encryption is asynchronous, so a synchronous write would need an unencrypted draft.
- An edit made before the editor has ever obtained its draft key has no draft. The editor looks for a draft for up to 120
  seconds while the service is away, and the gate waits 125 seconds for the offer.
- The Registry now holds up to four PostgreSQL connections for each replica instead of two. With three replicas that is up
  to six more. The [platform gates](verification-prd-0061-platform.md#recovery-and-revocation-with-three-replicas) measured
  87 of 100 in use with the smaller pool, so about 93 were expected with this one, and PostgreSQL keeps three for its
  administrator. The limit is now 200. The hosted `helm-replicas` job of the
  run above measured 61 when idle and 93 under load. PostgreSQL then used 981 MiB, with a peak of 1,292 MiB, of its 1,536 MiB.
- PostgreSQL may use two CPUs on Compose. On a one-CPU host the installer sets `FP_POSTGRES_CPUS=1`; set it yourself when you
  use `components/deploy/compose.yaml` directly. One CPU did not carry this load.
- Every request consumes a one-time proof, which Identity commits to PostgreSQL. On the shared test host one disk flush
  took four seconds, and all services waited for it. Pages then reload, and members continue from the draft. The commit
  stays durable because it prevents replay. Production storage needs low flush latency.
- Each refresh of an open Shell, every two seconds, costs about 100 Registry transactions. This limits how many members one
  PostgreSQL serves.
- Documents stores a full copy of the document for each accepted push. Combining revisions is a product decision.
- The Presentations content security policy blocks embedded `data:` fonts.
