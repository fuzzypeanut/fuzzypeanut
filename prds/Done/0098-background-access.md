# PRD — Background work follows a member's current access

Status: **Done (2026-12-29, AMD64).** The platform part is in this repository, and Mail and Calendar have theirs. [Acceptance](#acceptance) has the evidence. The answers to D-1 to D-7 are still provisional, and the owner can change them on the [owner checklist](../../docs/owner-checklist.md#open-questions).

## Problem

Applications check a member's access on each request. Work that no request starts had no such check:

- **Mail** kept synchronizing a mailbox and sending scheduled messages for up to 30 days after the member's last request. A denial counted only if the member themself was refused by Mail afterwards. A disabled account never gets that far.
- **Calendar** kept downloading a member's calendar subscriptions without any limit.

[docs/security.md](../../docs/security.md) promises that access ends at most 5 seconds after a committed withdrawal, background work included.

Contacts, Files, Documents, Spreadsheets and Presentations do no background work on a member's behalf, only housekeeping (expiry, cleanup, delivery of Audit records), which must go on.

## Requirements

| ID | Requirement |
| --- | --- |
| R-1 | An application can ask Authorization which of up to 100 members may use one of its own routes now. The answer needs current membership, the grant for the route and an enabled account. |
| R-2 | The application's own workload key authenticates the question. Its organization and plugin come from the key's admission, never from the request. Another organization is refused, and another application cannot be named. |
| R-3 | A member who is unknown, removed, denied or disabled is simply missing from the answer, and the caller cannot tell these cases apart: Identity is asked about every member in the question, whether or not they have the grant. If the policy or Identity cannot be read there is no answer at all, about anybody, and never a partial one. |
| R-4 | An application stops each member's background work within 5 seconds of the committed withdrawal, with any number of replicas. An answer is usable for 4 seconds from the moment the question was sent, and is checked again directly before each lasting effect. Long work, such as a download, ends at the latest when the last answer does, even while a question is open. |
| R-5 | Without an answer the work stops too, but nothing is recorded about the member. Questions are repeated with a growing, randomized pause of up to 15 seconds. |
| R-6 | A denial loses nothing: mailboxes, waiting messages, subscriptions and downloaded data stay. A denied member is asked about again about once a minute, and work resumes when access returns. Messages that are more than a day late are not sent without a question (D-6). |
| R-7 | A lasting denial is visible: the member sees that their mailbox or subscription is paused, and the application's health data and log give the number of paused members and the time of the first denial, without naming anyone. |
| R-8 | An application that needs this call cannot be installed on a platform without it. There is no quiet fallback to an older rule. |

## Contract

`POST /api/v1/authorization/application-access/check` in [contracts/authorization/v1.openapi.json](../../contracts/authorization/v1.openapi.json), with the scope `authorization:application-access`. Rust SDK 0.1.2 has the helper `ApplicationAccess`, which signs, shares and limits the questions; the Python SDK has the generated call.

- Migration `0018_application_access.sql` gives the scope to the workload keys that the controller has already admitted, so an update needs no new keys.
- A workload that an operator pinned in the trust bundle needs the new scope there, and qualifies only through an entry in the sharing admission that names it as `issuer`.

## Updating and going back

- `suite.sh update` migrates and starts the platform before it replaces the applications. Between the two, the old applications work as before.
- Mail and Calendar require SDK `>=0.1.2 <0.2.0`. A Registry of an older platform refuses them with `SDK_INCOMPATIBLE`.
- **Before going back to an earlier platform by hand, an operator who pinned `authorization:application-access` in `trust.json` must remove it.** The earlier Authorization does not know the scope and stops at start. Controller-admitted keys are not affected, and `suite.sh rollback` restores the earlier file.
- There is no command that returns only the platform to an earlier release: `suite.sh rollback` restores platform and applications together. The earlier Authorization refuses to migrate the newer database. If someone runs an older platform regardless, background work in Mail and Calendar stands still, and both say so in their log.

## Decisions

The coordinator decided these **provisionally** on 2026-12-28. The owner may change them.

| ID | Decision |
| --- | --- |
| D-1 | The contract above. |
| D-2 | The new SDK version is required; no fallback to Mail's 30 days. |
| D-3 | Mail's 30 days since the member's last request stay as an extra limit. A "yes" from Authorization does not extend them. |
| D-4 | A sign-in reset or a restriction of sign-in providers does not stop background work: the account is still enabled and still a member. |
| D-5 | A disabled application whose controller is down is a separate item (see below). |
| D-6 | **Question for the owner:** what happens to a message that became due while its sender had no access to Mail? Provisional answer: if access returns within 24 hours of the time it was due, it is sent. After 24 hours without access it is not sent any more. It appears as "Not sent" with the reason, its draft is open again, and the member sends it or deletes it. The same holds when the owner of a shared mailbox had no access. |
| D-7 | **Question for the owner:** what happens to a message that waits because the member made no request to Mail for 30 days? Provisional answer: it still goes out, however late, at the member's first request. The 24 hours of D-6 count only a denial. A wait because the platform gives no answer is treated the same way. |

## Known limits

- **A message whose transmission has begun is not recalled.** Mail asks directly before SMTP `DATA`. After that the message may go out. Until then a slow SMTP server may keep the connection open for up to 5 minutes after access has ended, but it gets no message.
- **A disabled application while the controller is down.** Its background work ends when the controller removes the workload and withdraws its key. Until the controller runs again, that work continues for every member who still may use the application, without a time limit. Members' requests are not affected, because the Gateway refuses a disabled application. Withdrawing the members' grants, or `workload-key withdraw` in Authorization, stops the work within 5 seconds. Authorization does not know which applications are disabled; the Registry does.
- **An uninstalled or replaced workload while the controller is down** has the same gap as a disabled application: it works on until the controller removes it and withdraws its key.
- **One workload may have 8 questions open at once, and all workloads together 16.** Beyond that Authorization answers 503, and the application asks again after a pause. The SDK asks one question at a time for each replica.
- **Work is paused for everyone while Authorization or Identity is down.** This is intended (R-5).

## Acceptance

- [x] Authorization: each withdrawal (grant, explicit denial, membership in the organization, membership in the group, disabled account) shows in the next answer, and so does its return; another organization or plugin is refused; no answer while Identity or the policy cannot be read (`components/authorization/tests/application_access.py`).
- [x] An upgrade gives admitted keys the scope, and the earlier release refuses the newer database.
- [x] Mail: each withdrawal timed from the commit to the last message and synchronization, on two replicas; slow SMTP and IMAP servers; Authorization and Identity down; more than 100 members. Passed locally on 2026-12-28 with this branch's SDK: at most 3.3 s to the last message and 3.2 s to the last synchronization in five runs; the waiting messages had all gone out 8 to 97 s after access returned. A synchronization that a slow server held while Authorization hung ended within 3 s. 200 allowed members with older work did not delay a requested synchronization or a message for a healthy server. Mail f98c387, which the suite pins, uses the platform's SDK 0.1.2 at the merged commit 38565852. The SDK is not published in a package registry; until then an exact commit of `main` is the agreed pin ([PRD 0052](../Todo/0052-component-repositories.md#requirements) R-2). The same test, `tests/background-access.sh`, is part of Mail's service suite, which passed in hosted CI at that commit ([`service`](https://github.com/fuzzypeanut/mail/actions/runs/52944049233/job/163917149796)).
- [x] Calendar: the same for subscriptions, with a slow calendar server. Passed locally on 2026-12-28 with this branch's SDK: at most 2.8 s to the last refresh in four runs; the first one 1 to 33 s after access returned. A download from a slow server while Authorization hung ended within 3 s, and a refresh that a database lock held until access had ended did not contact the server. Calendar ce3a824, which the suite pins, uses the same SDK commit. The same test, `tests/subscription-access.sh`, is part of Calendar's service suite, which passed in hosted CI at that commit ([`service`](https://github.com/fuzzypeanut/calendar/actions/runs/52933471568/job/163881733698)).
- [x] The suite pins both applications, and its update from the release before passes. The pins are Mail 1.0.0-dev.18 and Calendar 1.0.0-dev.28. The updates named here were run with the earlier versions that brought the check. For Calendar the update passed in the [`upgrade`](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/52544554245/job/162570956462) job of pull request 313, from 1.0.0-dev.25, which has no background access check, to 1.0.0-dev.26, which has it. For Mail it passed in the [`upgrade`](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/52659132447/job/162962934800) job of pull request 315 at eed06de3, from the platform before that pull request with Mail 1.0.0-dev.16, which has no background access check, to 1.0.0-dev.17, which has it. The job also covers an interrupted update and the rollback. The second one ([`providers`](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/52659132447/job/162962934824)), which updates Calendar with both checks in place, passed as well.

For R-7, the pause that a member sees in Mail's account list and in Calendar's subscriptions is read in the code (`web/Mail.svelte`, `web/Subscriptions.svelte`). No browser test shows it. The tests check the log in both applications and Mail's health data.
