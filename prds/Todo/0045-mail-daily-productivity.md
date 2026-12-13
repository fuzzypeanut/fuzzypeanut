# PRD 0045 — Mail increment 3: daily productivity

Status: **Implemented; verification incomplete.** Increment 3 of the [Mail PRD](../Done/0011-mail-proposal.md), which holds the shared context, data and transport boundaries, security obligations and verification rules. Evidence: [Mail verification](../../components/mail/VERIFICATION.md#increment-3--daily-productivity).

## Increment 3 — Daily productivity

| ID | Measurable acceptance criterion |
|---|---|
| M3-01 | Multiple signatures with an account-specific default inserted into new messages and replies. |
| M3-02 | Reusable message templates. |
| M3-03 | Snooze a message until a chosen time; it returns to Inbox unread. |
| M3-04 | Scheduled send with explicit cancellation and visible delivery status. |
| M3-05 | Authorized Contacts autocomplete when the optional lookup capability is bound; manual entry always works. |
| M3-06 | Files integration only when the storage capability is bound; otherwise hidden. |
| M3-07 | Configurable local retention of cached message bodies per account; server mail is untouched. |

## Remaining work

- M3-02: exercise templates in a test.
- M3-05: repeat the autocomplete check against the real Contacts lookup provider on main; the recorded result used a host fixture.
- M3-06: the verification record still says "not applicable". Files is now on main and Mail's Attach from Files and Save to Files are verified as Files capability C-7 ([Files verification](../../components/files/VERIFICATION.md#cross-application-capabilities-traceability)); update the Mail record to cite it.
