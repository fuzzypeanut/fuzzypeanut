# PRD 0046 — Mail increment 4: automation and collaboration

Status: **Implemented; verification incomplete.** Increment 4 of the [Mail PRD](../Done/0011-mail-proposal.md), which holds the shared context, data and transport boundaries, security obligations and verification rules. Evidence: [Mail verification](../../components/mail/VERIFICATION.md#increment-4--automation-and-collaboration).

## Increment 4 — Automation and collaboration

| ID | Measurable acceptance criterion |
|---|---|
| M4-01 | Bounded ordered filter rules (≤100 per account) applied once per message on new Inbox mail, replay-safe. |
| M4-02 | Authorized new-mail notifications with explicit opt-in and opt-out, disclosing only sender and subject. |
| M4-03 | Google and Microsoft OAuth mailbox integration where registration and approval are available; otherwise recorded as blocked. |
| M4-04 | Shared mailboxes and delegated access to current organization members, revocable with prompt effect. Owners share with a canonical account ID or an organization group; group membership is checked through the scoped Authorization contract on every request and never stored; invitation codes remain optional. |
| M4-05 | Meeting invitations (text/calendar) shown with Accept/Tentative/Decline responses sent as iTIP replies; Calendar integration only through an approved capability. |
| M4-06 | Provider-specific interoperability verified against representative IMAP/SMTP servers before compatibility claims. |
| M4-07 | Signed Mail qualifies on isolated Compose and Restricted K3s: Registry-verified package, controller-delivered `mail-credential-key` and `mail-destinations` inputs approved by the operator for the organization, fail-closed refusal without approval or inputs, workload readiness and activation, and Chromium through the real Shell sending over TLS. |

## Remaining work

- M4-02: exercise opt-in new-mail notifications in a test.
- M4-03: blocked until the owner registers Google and Microsoft OAuth clients ([owner checklist](../../docs/owner-checklist.md#owner-acceptances-and-approvals)).
- M4-06: interoperability with public providers needs real accounts and is a manual gate ([owner checklist](../../docs/owner-checklist.md#client-interoperability)). IMAP against GreenMail and Dovecot and SMTP against GreenMail are verified.
