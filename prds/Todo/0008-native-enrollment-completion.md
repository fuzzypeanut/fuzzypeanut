# Follow-up PRD — Universal native enrollment completion

Owner-approved transfer from [PRD 0004](../Done/0004-shell-design-sdks.md#controlled-development-integration).

## Dependencies

PRD 0004 shared invitation, canonical identity and existing credential flows.

## Acceptance and traceability

- Complete organization invitations, authorized authenticator resets, and subsequent authenticator enrollment or replacement using the shared interaction. Future native creation paths must reuse it.
- Keep invitations expiring and single-use. Restrict account access until policy is satisfied. Require fresh reauthentication for existing credential changes and verify the new authenticator before activation. Preserve canonical identity, password ownership, recovery and passkeys, prevent secret redisplay, and never send setup material to external services or logs. Preserve federated access where policy permits it.
- Verify invalid, expired and consumed invitations and setup replay, reset authorization and secret isolation, recovery, passkey continuity and federation in Chromium.

## Verification status

First administrator and ordinary user passed the shared QR invitation path on Compose. Organization invitation, reset and replacement remain open. [Original acceptance](../Done/0004-shell-design-sdks.md) · [Verification record](../../docs/verification-prd-0004.md)
