# Follow-up PRD — Organization and audit administration

Owner-approved transfer from [PRD 0004](0004-shell-design-sdks.md#controlled-development-integration).

## Dependencies

PRD 0002 owning authorities and PRD 0004 isolated administrative origin and verified protected operator operations.

## Acceptance and traceability

- Complete organization provisioning, broader reserved policy management, audit management and other outstanding supported settings writes.
- Qualify each identity, policy, registry, lifecycle and audit mutation, including scoped delegation, escalation prevention, recovery and existing destructive-operation confirmation where applicable.
- Verify authorizing grants, cross-origin and cross-tenant denial, stale versions, replay, actor attribution and protected recovery with the owning authority. Unsupported actions stay unavailable.

## Owner decisions (2026-12-10)

The owner approved the implementation plan and these scope adjustments. They supersede the broad first bullet above.

**In scope**

1. Edit the rules of an assigned application role in place, keeping the escalation guard, the revision check and the replay receipt.
2. Filter Audit reads by actor, action and time range inside the existing scoped reader.
3. Scoped JSONL export through the existing `platform.audit.read` grant, capped at 10,000 records and 8 MiB per response.

**Deferred; these actions stay unavailable**

- Creating, archiving or deleting organizations from the Shell. `fp-authorization install-policy` remains the provisioning path.
- Managing reserved `platform.*` permissions from the Shell. The operator-only boundary is kept.
- Reading or changing Audit retention and holds from the web plane.
- Group entitlements and the sharing directory stay operator-only.
- Prune, purge and checkpoint stay with the signed custodian.
- "Audit management" means filtering and export only.

Unsupported actions stay hidden. Verification runs on GitHub CI.

## Measurable acceptance criteria

| ID | Criterion |
|---|---|
| AC1 | In Chromium on the administrative origin, an administrator adds and removes a rule on an application role that a member holds. The Authorization check for that member flips between deny and allow accordingly. |
| AC2 | Resending the same `Idempotency-Key` and command returns the original revision. No second receipt is written. |
| AC3 | The same key with a different command or expected revision returns 409 and policy is unchanged. |
| AC4 | A stale revision returns 409 `POLICY_CONFLICT`. |
| AC5 | An ordinary member gets 403 on the role edit, the filtered read and the export, and the Shell shows none of these controls. |
| AC6 | An organization mismatch returns 403, a foreign `Origin` is denied, and the normal origin returns 404 on `/api/v1/admin/audit/export`. |
| AC7 | Escalation is refused with 403 and no state change when the administrator edits a role they hold; adds an allow they do not hold to an assigned role; removes a deny from an assigned role without holding that action; adds an action outside the installation ceiling or organization scope; makes an edit that would expose an entitlement to an assigned member who could not reach it before; or touches a role containing `platform.*` or a `platform.*` action. |
| AC8 | Each successful edit commits exactly one `access_change_receipt` and one `policy_operator_journal` row naming the canonical actor, checked in the owning database. |
| AC9 | An export holds at most 10,000 records and at most 8 MiB. When more records match, the response carries `FP-Audit-Next-Sequence` and resuming from it continues with the next record and no gap. Responses are `application/x-ndjson`, `Content-Disposition: attachment` and `Cache-Control: no-store`. An upstream body over the Gateway cap returns 503, never a truncated file. |
| AC10 | `actorId`, `action`, `since` and `until` (RFC 3339, `since <= until`) return exactly the matching records of the caller's organization in sequence order with correct `nextSequence` paging. Malformed values return 400. Records of another organization never appear, even when they match the filters. |

## Traceability

| AC | Implementation | Verification |
|---|---|---|
| AC1 | Authorization `policy.rs` `allows_access_change`, migration `0013_assigned_role_rules.sql`; Shell `ApplicationAccess.svelte` | Shell Chromium `FP_TEST_ADMIN_SHELL=1 FP_TEST_APPLICATION_ACCESS=1` |
| AC2–AC4 | `change_application_access` receipt and revision checks | Authorization conformance; Shell Chromium |
| AC5 | Authorization `authorized`; Gateway `audit_actor`; Shell `auditAllowed` and catalog gating | Shell Chromium (ordinary member context) |
| AC6 | Gateway `export_audit`, `read_audit`, `admin_policy` | Shell Chromium (default and administrative modes) |
| AC7 | `policy.rs` assigned-role guard and simulation; SQL structural checks | Authorization unit tests; Authorization conformance; Shell Chromium |
| AC8 | `change_application_access` journal and receipt | Authorization conformance; Shell Chromium fixture database check |
| AC9 | Audit `GET /api/v1/audit/records/export`; Gateway `export_audit`; SDK `exportAudit`; Shell export | Audit black-box; Shell Chromium |
| AC10 | Audit filtered `read`, migration `0005_audit_filters.sql`; Gateway `AuditPage`; SDK `readAudit`; Shell filter form | Audit black-box; Shell Chromium |

## Known limits

- `occurredAt` is supplied by the writing service; time filters trust it. Ordering and paging always use the ledger sequence.
- Exports are not themselves recorded as Audit events (out of scope by decision).
- Editing an assigned role changes every holder's access at once; the Shell asks for explicit confirmation and the authority refuses edits that would expose entitlements no holder or the administrator could reach before.

## Verification status

Done for the owner-approved scope. Organization profile and membership, role definition and assignment, resource entitlements, protected account administration and scoped Audit reads have PRD 0004 browser evidence. Assigned-role rule edits, filtered Audit reads and scoped export passed the Authorization and Audit suites and AMD64 Compose Chromium on 2026-12-10. ARM64, Restricted K3s and manual screen-reader evidence remain release gates. [Verification record](../../docs/verification-prd-0018.md) · [Original acceptance](0004-shell-design-sdks.md) · [PRD 0004 verification](../../docs/verification-prd-0004.md)
