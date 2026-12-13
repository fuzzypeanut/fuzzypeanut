# PRD 0014-4 — Documents increment 4: Office interoperability, first slices

Status: **Done for the qualified subset.** Increment 4 of the [Documents PRD](0014-documents-native.md), which holds the shared context. The first interoperability slice, PDF, review comments, tracked-text conversion and native tracked review qualified as signed `1.0.0-dev.13` and entered private controlled development at `c5c2b71` ([evidence](../../docs/verification-documents.md#documents-dev14-in-persistent-owner-dev)). The explicit requirements this subset does not cover continue as [PRD 0049](../Todo/0049-documents-office-fidelity.md).

## Increment 4 Office interoperability traceability

| Gate | Customer outcome and evidence |
|---|---|
| O1. Package safety | Open bounded DOCX and ODT packages without executing markup, fetching linked resources or loading active content. Verify archive traversal, malformed XML, external relationships, excessive compression and document bounds. |
| O2. Editable interchange | Import and export editable paragraphs, styles, character formatting, lists, indentation, tables, images, links, headers, footers, numbering and page setup. Verify paragraph and cell edits after import. Surface approximations and refuse important content that cannot be converted safely. |
| O3. PDF | Export a dedicated PDF through the existing paginated layout. Check text, links, images, paper dimensions, repeated headers and page boundaries in a PDF reader. |
| O4. Compatibility | Retain business correspondence, resume, technical report, contract, multi-page table, image-heavy, complex formatting and unsupported-feature fixtures. Test round trips with independent Office-compatible clients where available. Distinguish verified, approximated, rejected and untested features. |
| O5. Native integration | Use the existing authorized library and editor, signed packaging, assets, comments and revision history. Test import and export in isolated Docker. Do not deploy into owner-dev or integrate until authorized. |

Section breaks, advanced pagination, multi-page tables, floating objects, tracked changes and comment interchange retain explicit acceptance gates.

The [Increment 4 verification record](../../docs/verification-documents.md#increment-4-first-interoperability-slice) tracks the implemented subset and all remaining gates.

The [PDF and review interoperability evidence](../../docs/verification-documents.md#increment-4-pdf-review-comments-and-tracked-text-conversion) records the qualified conversion subset. Full tracked-review interchange, section-specific layouts, advanced table pagination and broader fidelity qualification remain explicit requirements.

## Native tracked review acceptance

| Gate | Required evidence |
|---|---|
| R1 editing and review | Existing editors can switch between editing and suggesting. Suggested inline insertions and deletions retain their author, time and text. Reviewers can navigate, accept or reject one or all pending changes. Unsupported edits report an explicit boundary. |
| R2 persistence and permissions | Review state persists with document and revision content. Viewers and commenters retain existing read and comment rights. Only current authorized owners and editors propose or resolve changes. The authority rejects forged new actor attribution. |
| R3 collaboration | Review changes and decisions converge through the existing ordered transaction model. Verify concurrent sessions, reload, reconnect, undo and permission withdrawal. |
| R4 Office interchange | DOCX and ODT preserve editable changes for the supported subset. Unsupported revisions stop with a diagnostic and an original-file recovery option. No implicit accept or reject during conversion. |

The qualified development checkpoint is `documents/1.0.0-dev.13` at `e79c259`. Section-specific layouts, threaded comment interchange, font fidelity and broader compatibility remain separately tracked under Increment 4.

The [native tracked review evidence](../../docs/verification-documents.md#native-tracked-review) records the verified subset, the independent Writer fixtures, and the remaining integration gates.

Documents Increment 4 entered private controlled development on local main at `c5c2b71`. Additional feature expansion is frozen. The [live integration evidence](../../docs/verification-documents.md#documents-dev14-in-persistent-owner-dev) preserves the Office fidelity, accessibility, licensing, security and production qualification obligations.
