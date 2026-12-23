# Settings v1: combining rules

PRD [0066](../../prds/Todo/0066-settings-levels.md), first SDK increment. The
same pure algorithm is used in Rust, TypeScript and Python. This is not a
settings service, permission grant, admission change or UI implementation.
Applications must validate declared types, authorize each read/write, persist
the stored values separately and audit diagnostics under the eventual settings
API. A caller must never pass a private value to an unauthorized diagnostic.

## Wire-shaped inputs and results

Every input has named optional levels `server`, `organization`, `personal` in
that precedence order. Missing and null levels mean unset. These helpers are
for already validated, authorized values, not for accepting an arbitrary API
payload.

- **Merge:** each level is a list of strings, in stored order. The result is the
  ordered union, preserving first occurrence and the highest source of each
  entry. No lower-level removal is possible. The application validates and
  normalizes items as appropriate (e.g. domain case), and enforces the declared
  per-level size of at most 10,000 entries. The effective union can be larger.
- **Override:** each set level contains a `value` and a boolean `locked`
  (defaults to false). False, zero and empty strings are values, not absence.
  A locked value terminates traversal; otherwise the lowest set level wins.
  With no value the result is null; the application supplies its declared
  default. Source and lock state are retained.
- **Limit:** each level may specify inclusive finite `min` and/or `max`.
  Validate each local range (minimum <= maximum). Intersect in precedence
  order by clamping the new endpoints into the inherited range. A lower layer
  may tighten but never widen the inherited range. When a lower bound conflicts
  with the opposite inherited bound, that inherited endpoint is the source of
  the clamped bound. A tie keeps the higher source. Clamp the selected finite
  value into the final range; never rewrite the value or bounds stored by the
  caller. An omitted final bound/source is null. Invalid numeric input/range
  raises an error in each SDK. The owning service is responsible for rejecting
  out-of-range lower-level writes, confirming conflicts from higher-level
  writes, showing overridden settings, and enforcing the result in requests
  and jobs.

## Acceptance/traceability for this increment

| PRD criterion | Scope covered here | Verification |
| --- | --- | --- |
| S-12 | All three SDKs export pure merge/override/limit helpers | Existing SDK wire test suites run the same `combining-v1.json` fixtures |
| S-15 | Order-independent evaluation of stored named levels, including conflicting opposite bounds, relaxation/removal, zero and invalid local ranges | Shared vectors, all three SDKs |
| S-7/S-8 | Source metadata for effective value/list entries/bounds | Shared vectors; UI, access and redaction remain pending |
| S-1–S-11, S-13–S-15 remaining | Signed declaration, settings API, permission and storage enforcement, UI, diagnostics/audit, write conflict/confirmation and timing, plugin-template example | Subsequent PRs; not implemented by this increment |

Verification: use the existing containerized `bash tools/distribution/qualify-ci.sh sdk` job. Do not mark PRD 0066 Done until every criterion and the dependent application declarations have been verified.
