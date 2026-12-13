# PRD 0016-4 — Presentations increment 4: Office interoperability and the Files resource provider

Status: **Done.** Increment 4 of the [Presentations PRD](0016-presentations-native.md), which holds the shared context. The Office subsets qualified in `1.0.0-dev.7` with Impress as the independent client, and the resource provider is integrated at `3abd5ae` ([evidence](../../docs/evidence/presentations-files-provider/README.md) · [deployment](../../docs/evidence/native-interoperability-integration/README.md)). Keeping presentations in Files is [PRD 0043](../Todo/0043-office-editors-require-files.md). Fidelity with actual PowerPoint is on the [owner checklist](../../docs/owner-checklist.md#client-interoperability).

## Owner-approved Office interoperability

| Scope | Acceptance evidence |
|---|---|
| PPTX | Retain separate editable masters, layouts and objects. Verify native import, an edit, and subsequent export with independent client evidence. |
| ODP | Retain editable objects and supported chart data, notes, page settings and groups. Verify with an independent client and record fidelity changes. |
| PDF | Export selectable text, vector geometry and embedded picture objects at the slide dimensions. Report unsupported output features. |
| Preservation | Run archive and external-content regressions and existing native editor checks. Keep this work after the qualified dev.6 commit. |

## Files resource capability

Owner approved implementation on `aaf12b9`. Consume the common Office resource contract from `8f668ba` byte for byte and qualify against Files `3f2e9fa`. The existing Presentations application remains the authority for deck contents, sharing and revisions. Sharing through Files and data ownership are now subject to the [amendment](0016-presentations-native.md#amendment-2026-12-13-presentations-requires-files) and its open owner question.

| Acceptance | Verification |
| --- | --- |
| Discover, create, organize and open an authorized deck | Actual signed Files and native editor in Compose |
| Round-trip an editable presentation with formatting, notes and assets | Native fixture plus signed Files export and import |
| Enforce transfer bounds, checksums, tenant scope and current grants | Provider tests and signed requests before and after withdrawal |
| Attribute successful creates, imports and exports | Platform Audit ledger with the canonical member and deck ID |
| Preserve the native application and package contracts | Existing backend, frontend and signed manifest regression checks |

[Signed Compose evidence and remaining integration gates](../../docs/evidence/presentations-files-provider/README.md).
