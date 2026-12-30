# Settings v1: combining rules

PRD [0066](../../prds/Done/0066-settings-levels.md) defines how the Rust,
TypeScript and Python SDKs combine settings. Applications validate declared
types, authorize each read and write, and persist the stored values separately.
The Gateway records a diagnostic disclosure in Audit before returning a report.
Keep private values out of diagnostics and Audit.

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

## Checking a proposed limit

For S-12 and S-15, the SDK wire suites run [the same write vectors](limit-writes-v1.json).
The service first checks the signed declaration, authorization, wire shape and
revision. Pass the inherited effective range to `limit_conflict` (TypeScript
`limitConflict`). Use an unbounded range for a server write, the server bounds
for an organization write and both resolved levels for a personal choice.
Use a scalar for that choice, a bounds object for an administrative limit or
null to clear a value. A refusal includes only the allowed range. The service
must reject the whole write on a conflict or validation error.

After validating a server proposal, call `affected_organizations` (TypeScript
`affectedOrganizations`) with that range and the stored bounds by organization
for the same setting. Omit both endpoints when clearing the server constraint. Use only
trusted server-side data. Return a confirmation challenge only to a caller
authorized to see the impacted organizations. Bind and recheck the impact,
proposed values, actor, scope and revisions in the service before committing.
Never send the map to a client. Personal choices remain stored and are clamped
on read. These helpers perform no storage, authorization or token issuance.

| PRD criterion | Acceptance | Verification |
| --- | --- | --- |
| S-12, S-15 | New inverted or out-of-range writes return `LIMIT_CONFLICT` and the inherited range. Equal endpoints and clearing succeed. | Shared conflict vectors and non-finite number tests in each SDK |
| S-15 | Identify affected organizations on either bound without exposing values. Preserve stored limits on relaxation and removal. | Shared impact and combining vectors. The signed browser fixture covers the confirmation and the notice. |

## Combining rules coverage

| PRD criterion | Scope covered here | Verification |
| --- | --- | --- |
| S-12 | All three SDKs export pure merge/override/limit helpers | Existing SDK wire test suites run the same `combining-v1.json` fixtures |
| S-15 | Order-independent evaluation of stored named levels, including conflicting opposite bounds, relaxation/removal, zero and invalid local ranges | Shared vectors, all three SDKs |
| S-7/S-8 | Source metadata for effective value/list entries/bounds | Shared vectors |

Verification: use the existing containerized `bash tools/distribution/qualify-ci.sh sdk` job. [PRD 0066](../../prds/Done/0066-settings-levels.md#progress-by-requirement) has the evidence for the other criteria.

## Discovering settings

The [Shell catalog](../shell/v1.openapi.yaml) reports `hasSettings` for applications
with signed declarations. On the workspace origin, request
`GET /api/v1/registry/settings/{plugin}` with the same `X-FP-Organization` to
read one application's public metadata and its settings path. The Gateway
checks the application and its effective settings route against the same active
candidate. Fetch the values separately. Discovery grants no access to an
operation.

On the administrative origin, `GET /api/v1/admin/application-settings/{level}`
lists applications with a signed declaration at `server` or `organization` and
the corresponding grants. It reads no setting values. Append `/{plugin}` to
read a single stored snapshot or PUT a settings v1 patch. An application can put
reading and changing its settings on routes with different permissions. Both return the
level's declarations and `snapshot`. Supply `X-FP-Organization` even for the
server level. Writes require the same origin. The Gateway derives the path
and workload from the active candidate and checks the read permission, write
permission for changes, and independent management grant. The application
still checks the grant on every request, including retries.

## Settings v1 HTTP contract

[OpenAPI 3.1](v1.openapi.json) defines the five routes for PRD 0066 S-3. Replace
the example prefix with the signed plugin route prefix. The gateway and service
must both enforce the delegated operation. An application declaration grants
no permissions.

Settings v1 replaces application configuration v1, which is removed. It is the only
public settings contract.

Secrets never go through settings v1. They stay with the workload's `secretRefs` and
the values that the operator or administrator supplies at installation. A provider or
application that declares a field with a secret-like name gets no special treatment:
the value is stored, returned to administrators and shown like any other. `private`
only withholds a value from diagnosis.

An infrastructure provider can declare settings at the server and organization levels.
Its routes for the other levels are never called. The administrative pages list its
settings with those of the applications. The workspace lists neither the provider nor
its settings, and Personal settings and diagnosis leave it out.

| Route | Authority and scope |
| --- | --- |
| server | Server settings permission for this application across the installation |
| organization | Organization settings permission for the delegated organization |
| personal | The authenticated member in the delegated organization |
| effective | Read-only for that same member |
| diagnosis/{member} | Separate diagnostic permission for the selected organization and application |
| diagnosis/{member}/test/{setting} | The same permission. Only for a setting that declares a `test` |

Use the [application settings permission check](../../components/authorization/README.md#settings-permissions)
for server, organization and diagnostic requests. These require an interactive
route proof issued through the administration Gateway. A workspace proof for
the same member and application is insufficient. Verify the result on every
request before reading values, replaying a response or making a change.
Resolve organization and acting member from the verified delegation. Never
accept a tenant or actor override in a request body. Verify the diagnostic target
belongs to that organization before retrieving values. Apply the same checks
on replay. Return a generic refusal without distinguishing foreign members.
Only diagnosis accepts a target member, and it has no write operation.

### Inherited server values

On `GET /settings/organization` the administrative Gateway requests
`X-FP-Include-Inherited: server`. Check the organization permission as usual.
Read the organization's snapshot and the server layers that apply to it in one
consistent read. Return those layers in a separate `inherited` map beside
`revision` and `values`. Include only settings declared at both levels.
Omit private values, references and resource IDs. For a per-resource limit
return only the shared bounds. Never include a server revision, affected
organizations, member details or settings declared only at server level.

The Gateway validates this map against the active signed declaration and
exposes it beside the Shell's `snapshot`. An empty map means no server layers
are set. Older applications may omit the map. Without the header, return
the ordinary snapshot. Keep the map out of writes and receipts. Clients
refresh it after saving. The application enforces current locks and limits
even if the editor has an older view. This read grants no server access.

### Writes and replay

A snapshot holds the revision and explicitly stored values for one scope.
PUT applies a nonempty map of changes atomically. Omitted keys are unchanged
and null removes a local choice. Reject unknown IDs and undeclared levels,
wrong types, invalid choices, more than 10,000 strings per stored list, and
invalid or unauthorized locks. Accept plain values for a single level, arrays
for merge, value and lock objects for override, and numeric bounds for limit.
A personal numeric choice within a limit is a plain number. Only a higher
level can lock a value. Enforce the declared rule and type in the application.

Scope each request ID by application, route, organization where applicable,
and authenticated actor. Check for an exact authorized replay before comparing
revisions. Advance the scope revision by exactly one for each accepted PUT.
On an exact retry return the original response, including that revision,
even after a later write. Refuse a different payload under the same ID.
Check the revision and inherited limits in the same transaction as the
update and replay record. A stale write changes nothing.

For managed settings through the administrative Gateway, a failure after
dispatch may follow a committed application write. The Gateway returns
`OPERATION_OUTCOME_UNKNOWN` with the HTTP status, not a snapshot or an
application error. Once authorized, retry the exact original request, including
its `requestId`, revision, values and any confirmation. A new request ID is not
a recovery attempt. Pre-dispatch errors carry `OPERATION_NOT_DISPATCHED` or
`OPERATION_DENIED` instead; reads retain their existing status handling.

For a conflicting higher-level change return LIMIT_CONFIRMATION_REQUIRED
only to an administrator entitled to see the affected organizations. Bind
the opaque confirmation to that actor, scope, proposed values, revisions and
impact. Repeat with a fresh request ID. Recheck permission and impact before
commit. A lower-level conflict returns LIMIT_CONFLICT with the permitted range.

When a limit would delete authoritative content sooner, or the application's
retention policy requires the same safeguard for other stored data, return a
409 with code `DELETION_CONFIRMATION_REQUIRED`, an opaque `confirmation`,
nonnegative counts `members` and `items`, and a `graceDays` delay of **at least
one full day**. Honor that delay after confirmation. Each application's PRD
defines the delay and the treatment of data that can be fetched again from
an authoritative source. Use whole numbers within the safe integer range.
Return only counts for members and items, without names or IDs.
A server change that also overrides saved organization bounds must list those
`organizations` in the same challenge. An organization response must omit that
field. Keep using `LIMIT_CONFIRMATION_REQUIRED` for server conflicts without a
deletion warning. The administrator can cancel or explicitly confirm the same
values with the same revision and a new request ID. Recheck authorization,
the proposed change, the grace period and the affected population at commit.
Bind to the affected organizations, their relevant revisions, the affected
members and the items at risk. Matching counts alone do not establish that
the same people and content are affected. A challenge expires if that set
changes, including a replacement that leaves the count unchanged.

A changed snapshot revision returns `STALE_REVISION`. If the revision still
matches but a submitted confirmation has expired or no longer matches, return
409 with only `{"code":"STALE_CONFIRMATION"}`. Discard the token, keep the
draft and submit it again without confirmation and with a fresh request ID
to obtain a current review. Neither conflict changes the stored settings.
A confirmation never bypasses an application's warning or retention delay.

Effective responses use the shared SDK outputs. A merged list can include up
to 30,000 distinct sourced entries. For a private diagnostic result return only
`{"private":true,"set":true}` or `{"private":true,"set":false}`, never a value,
source, bounds, count or content. Use the trusted declaration to project this
response on the server. Structural schema validation alone cannot establish
which IDs are private. Never log values or include them in a refusal.

## Diagnostic tests

An application can offer a read-only test beside a setting, for example "is mail
from this sender blocked for this member?". The signed declaration names it:

```json
"test": {
  "title": "Check a sender",
  "description": "See whether mail from this sender reaches the member's Inbox.",
  "inputs": [
    {"id": "mailbox", "title": "Mailbox address", "maxLength": 254},
    {"id": "sender", "title": "Sender address", "maxLength": 320},
    {"id": "sender-name", "title": "Sender name", "maxLength": 200, "optional": true}
  ]
}
```

- A setting has at most one test, with 1 to 8 text inputs. A private setting
  cannot have one.
- The Shell shows the form in **Member settings** after the administrator opens
  the member's settings and selects this setting. The administrative Gateway
  sends `POST diagnosis/{member}/test/{setting}` with `{"inputs": {...}}`.
  An empty optional input is left out.
- The route needs the POST method and a route permission in the manifest.
  Check the `diagnose` permission and the member's organization on every
  request, before reading the body, as for a diagnosis. Change nothing.
- Answer `{"result": "...", "details": [...]}` in plain text without line
  breaks. `result` is one sentence. Each of at most 100 details has a `text`
  and can have the `source` level and the UTC time `since` when it was added.
  The Gateway refuses any other field or a level the setting does not declare.
- A 400 must never depend on the member's data. The administrator sees that a
  test was refused, and Audit records only an answered test, so such a refusal
  would tell the administrator something about the member without a record.
  Use 400 only for a malformed input, and decide it before reading anything
  about the member. The same holds for every other refusal, apart from the
  permission and membership checks above. If nothing matches the input, for
  example an unknown mailbox, say so in a normal answer.
- Never include a value of a private setting or the member's content, unless the
  application's own PRD names it.
- The Gateway records each answered test in Audit before showing it, in the
  same way as a diagnosis and without the inputs. The member sees it in
  **Settings access**. An application does not have to send its own record.

Upgrade the Registry, Gateway and Shell before admitting a manifest with a
`test`. Older validators reject the declaration.

## Built-in defaults

For a plain value or an override, return a built-in default as
`{"value":false,"source":null}` when no level supplied a choice. A default
cannot be locked. The value still follows the signed type. An explicit
choice of the same value has its own level. A null result for the entire
setting means there is no effective value. Private diagnostic markers and
computed measurements retain their separate rules below.

## Source of a number within limits

The source of the effective number can differ from the sources of its bounds.
For example, a member can choose 14 days within an organization's maximum of
14, or the maximum can reduce a saved choice of 25 to 14. Only the application
knows which happened.

In effective and diagnostic responses a numeric limit can include
`valueSource`. Use the declared level that supplied the number. If a bound
changed it, use the source of that bound. An explicit choice equal to a bound
keeps its own source. Use `null` for an unchanged built-in default with no
choice at any level. Omission means that the application did not supply this
information. Never infer a choice from the displayed number alone. Keep
`minSource` and `maxSource` unchanged. Writes cannot specify any source.

## Read-only values

A signed `"readOnly": true` field describes a number the application computes for
the selected member in the current organization. For example, a storage service
can report the number of bytes used. Use only the personal level. A read-only
field cannot be private, a record reference, a resource map or a combining rule.

Return `{"value":128,"source":"personal"}` for that field in the member's
effective response and in an authorized diagnosis. The source identifies whose
usage is measured. Label the value as calculated and include any unit in the
signed title, for example `Storage used in bytes`. A member makes no choice
for this field. Do not include names, paths or item IDs. Omit the field from
stored snapshots. Reject writes including clears and mixed patches atomically,
without changing the revision. A declaration grants no access to another member.

## Organization records

Use `"editor": "application"` for records that need the application's own
editor and permissions. Declare `"levels": ["organization"]` and
`"private": true` with exactly one of these shapes.

| Record | Declaration |
| --- | --- |
| A number for each resource, such as a member's quota | `"type": "number"` and `perResource` naming the resource type |
| A collection of records, such as external folders | `"type": "list"` and `referenceType` naming the record type |

Both types belong to the plugin's namespace. The Shell lists the declaration
under organization settings, or under server settings for a single workspace.
The administration Gateway supplies the configured HTTPS `workspaceOrigin`
with these organization snapshots. The Shell opens the signed plugin's
workspace for the selected organization in a separate tab without sending
a referrer. An application response cannot provide a destination. Older
Gateways leave the Shell with the application's name and instructions.
The application checks its existing permission whenever it opens or changes
a record. A settings grant alone gives no access to records.

Omit these IDs from stored settings snapshots and inherited values. Reject
any settings write or clear that targets one of them, even alongside a valid
change. Keep each record in one place and use its existing API. Diagnosis
returns only the private marker for each declaration. For a number per
resource, `set` describes the override for the selected member. For a list,
it describes whether the organization has any entries. Never return record
IDs, counts, names or destinations here.

Upgrade the Registry, Gateway and Shell before admitting manifests that
use this field. Older validators reject the declaration.

## Personal resource values

A signed `referenceType` identifies the kind of application record named by a
personal text value or an ordered list of IDs. Read and edit the records through
the existing application API. There is one authoritative copy. Changing the
selection or order grants no access and does not delete a record.

For a signed `perResource` declaration, use a `byResource` object at the
personal level. Keys are opaque IDs of the declared application resource.
The following change stores seven days for one collection and clears the
choice on another. Other collections keep their choices.

```json
{
  "revision": 4,
  "requestId": "93d7497d-ac2b-4090-a250-c6afc1909382",
  "values": {
    "org.fuzzypeanut.calendar.history": {
      "byResource": {"collection-1": 7, "collection-2": null}
    }
  }
}
```

- A write names at least one resource. Clear individual choices explicitly.
  Reject a whole-setting null for a resource map, unknown keys, duplicate
  JSON keys, mismatched types and nested maps. Stored snapshots omit cleared
  entries. Omit the setting when no personal choice is stored.
- Check every resource and referenced record against the authenticated member,
  organization and application before reading or committing, including on
  retries. Check that a referenced record belongs to the selected resource.
  Refuse the whole request generically if any check fails. Use existing
  revision and replay rules for the complete change.
- For a numeric limit, store server and organization bounds once. Each managed
  level uses ordinary `min` and `max` bounds, never a `byResource` map. Apply
  the existing limit helpers independently for each resource, including those
  without a personal choice. Effective results use the same `byResource`
  keys with each resolved value and its sources.
- Diagnosis requires the target member's resource access and the caller's
  separate diagnostic permission. For a private declaration, return **one**
  `{"private":true,"set":true}` or `{"private":true,"set":false}` across the
  setting. Never include the map, record IDs, resource IDs or counts.

### Contacts sharing count in organization settings

For the signed public boolean override `org.fuzzypeanut.contacts.organization-sharing`,
the administrative Gateway asks the existing organization settings route for
`X-FP-Include-Shared-Books: count`. Contacts may include `existingSharedBooks` on
that GET. The optional value is a nonnegative safe integer scoped to the selected
organization. Omission indicates an unavailable count. The Gateway rejects that
field in server responses and write receipts. The Shell refreshes the count
after saving and explains that disabling sharing preserves existing shares.

Contacts supplies the optional projection separately under PRD 0069. A server administrator can
see it through the selected organization's settings with the organization grant.

Local AMD64 checks passed for 45 Gateway tests, SDK qualification, 32 Shell
tests and an offline Chromium component fixture. The Shell check reported
three pre-existing warnings. Chromium used the standalone Contacts declaration
from `1a34b3d` with simulated settings responses, including a changed count after
a write, zero and an omitted count under a server lock. Live cross-repository
qualification remains open.

```sh
bash tools/distribution/qualify-ci.sh unit gateway
bash tools/distribution/qualify-ci.sh sdk
docker build --target web --build-arg FP_GATEWAY_IMAGE=scratch -t fp-0066-contacts-shell:local -f components/shell/Dockerfile .
docker build -t fp-0066-contacts-browser:local -f components/shell/tests/Dockerfile components/shell
bash components/shell/tests/run-contacts-sharing-count.sh ../contacts-import-and-settings/plugin.json
```

## Personal settings refresh

| PRD 0066 | Acceptance | Verification |
| --- | --- | --- |
| S-6, S-10 | A choice saved in a separate session appears in the open, untouched editor within five seconds. Clearing the choice restores inheritance. | Chromium signed application fixture, two client writes |
| S-3, S-7 | A newer revision never replaces an unsaved draft or silently advances its base revision. Locks continue to apply while editing. | Chromium stale-draft, lock, unlock and replay cases |

## Personal route constraints

| PRD 0066 | Acceptance | Verification |
| --- | --- | --- |
| S-3, S-7 | Personal PUT accepts values, unlocked overrides, individual resource edits and clears. Both personal snapshots and writes reject locks and managed bounds. | settings.py validates the route schemas and tests the same payloads on the administrative routes |
| S-3, S-8 | A personal value can never be the source of a lock in an effective or diagnostic result, including a resource result. | Effective and Diagnosis fixtures |

The personal schemas extend the shared revision and replay envelopes. The
TypeScript generator preserves both the reference and the additional property
constraints. The SDK job compiles `tests/personal-settings.ts` against the
generated types and checks that the corresponding administrative requests
still accept bounds and locks. Services must also check each signed setting,
its levels and the current policy before committing.

## Checking an override write

| PRD 0066 | Acceptance | Shared test |
| --- | --- | --- |
| S-3, S-7 | A higher lock blocks both replacement and removal. Its owner may unlock or clear it. Lower locks do not constrain higher writes. | [Override write vectors](override-writes-v1.json) |
| S-7, S-12 | Only a declared level with a lower declared level may set a lock. Use identical checks in all three SDKs. | Rust, Python and TypeScript wire suites |

Call `can_write_override` (TypeScript `canWriteOverride`) with the signed
override declaration's levels, the current stored layers, the target level
and the validated proposal (null clears). The result covers level and lock
rules only. Authorize separately and check value types, revisions and locks
inside the same transaction before applying any change. Preserve the stored
lower choices when locking or unlocking. Do not send other scopes' values to
the client to run this check.

### Personal choices outside current bounds

For a numeric setting with the limit rule, the editor checks the stored number
against the effective range with the SDK's `limitConflict`. A mismatch leaves the
personal choice intact and explains when it will apply again. The numeric input
references the explanation, current value and both available bounds through
`aria-describedby`. The same SDK check validates a new number on submission.
Clearing a personal choice remains available even if its saved value is now
outside the range.

### Integrated platform checks

The settings integration uses the managed settings, diagnosis and inherited
organization branches through `e167faf`, workspace editor links and Contacts
counts through `3381907`, and personal validation through `c48c731` on
`03cc213`. No frozen application source or pending installer removals were
imported. Local AMD64 SDK qualification and both signed Chromium settings
runs passed. The Shell build reported three existing Svelte warnings.

```sh
bash tools/distribution/qualify-ci.sh sdk
docker build -f components/registry/Dockerfile -t fp-0066-suite-registry:local .
docker build -t fp-0066-suite-gateway:local components/gateway
docker build --build-arg FP_GATEWAY_IMAGE=fp-0066-suite-gateway:local -t fp-0066-suite-shell:local -f components/shell/Dockerfile .
docker build -t fp-0066-suite-browser:local -f components/shell/tests/Dockerfile components/shell
export FP_TEST_BROWSER_IMAGE=fp-0066-suite-browser:local FP_TEST_SHELL_IMAGE=fp-0066-suite-shell:local
export FP_TEST_AUTH_IMAGE=fuzzypeanut-fp-auth:ffd2dc067fa7 FP_TEST_IDENTITY_IMAGE=fuzzypeanut-identity:ce5e7d588e5d
export FP_TEST_AUTHORIZATION_IMAGE=fuzzypeanut-authorization:6f7f1b24ff3c FP_TEST_REGISTRY_IMAGE=fp-0066-suite-registry:local
export FP_TEST_OIDC_IMAGE=fuzzypeanut-oidc-wrapper:9ebf06850855 FP_TEST_AUDIT_IMAGE=fuzzypeanut-audit:5b3d4674e0d5
FP_TEST_ADMIN_SHELL=1 FP_TEST_SERVER_SETTINGS=1 bash components/shell/tests/run-browser.sh
FP_TEST_SETTINGS_DECLARATIONS=1 bash components/shell/tests/run-browser.sh
```

Local builds limited Rust parallelism to three jobs per service. Set
`FP_TEST_WHEELS` to the pinned test wheel cache when it is outside the default path.

### Settings diagnosis history (0066 S-9)

The administrative Gateway requires a valid report, a fresh grant and a
durable Audit receipt before returning a diagnosis. It checks permission
again after recording. The entry records authorization to disclose, even if
the final permission check or network delivery fails. The catalog and periodic
permission checks do not create views. Audit receives identifiers and a signed
instant, never the report or its values. The record of a [diagnostic test](#diagnostic-tests)
also has `testId`, the ID of the tested setting. It never holds the inputs or
the answer. Records without `testId` are views, or were made before the field existed.

Account → Settings access reads retained records for the active member of
the selected workspace. The Gateway checks the session and active membership
before and after fetching. No diagnostic permission or Audit reader role is
required. A page has at most 20 entries. Its `before` cursor requests older
records in reverse ledger order. Neither the administrator nor the application
can select a different target on this self route.

The issuer's short-lived proof binds the account, workspace and, when
recording, the target and application. The application Gateway has only
`audit:own-diagnoses`. The administrative Gateway also uses `audit:diagnosis`.
Ordinary workload writers cannot create a diagnostic record. Member history
uses the ledger directly and follows its retention policy.

Local AMD64 verification used the integrated platform commands above,
rebuilding the amended services and browser with the following tags.

```sh
docker build -t fp-0066-history-audit:local components/audit
docker build -t fp-0066-history-gateway:local components/gateway
docker build --build-arg FP_GATEWAY_IMAGE=fp-0066-history-gateway:local -t fp-0066-history-shell:local -f components/shell/Dockerfile .
docker build -t fp-0066-history-browser:local -f components/shell/tests/Dockerfile components/shell
export FP_TEST_AUDIT_IMAGE=fp-0066-history-audit:local FP_TEST_BROWSER_IMAGE=fp-0066-history-browser:local FP_TEST_SHELL_IMAGE=fp-0066-history-shell:local
bash components/audit/tests/run.sh
bash tools/installer/test-settings-policy.sh
bash tools/distribution/qualify-ci.sh sdk
FP_TEST_ADMIN_SHELL=1 FP_TEST_SERVER_SETTINGS=1 bash components/shell/tests/run-browser.sh
```

All four passed. Tests include disabled recording, malformed reports,
independent grants, a different workspace, duplicate recording, paging and
an ordinary member's view. The policy script tested fresh and upgraded
Compose and Helm configurations in containers. A full deployed upgrade,
hosted CI and production approval remain separate.

### Last-level override locks

The Gateway rejects a lock in a stored layer, a proposal or a diagnostic
result if its signed declaration has no lower level. The declaration's array
order is immaterial. Organization editors still display a server lock when
organization is the last level. The editor checks this as a server layer
before disabling its controls.

Local AMD64 checks passed with 46 Gateway tests, 59 Registry tests, 16
Authorization tests, the Authorization PostgreSQL suite, 35 Shell tests
and the isolated Chromium Contacts editor under a server lock. The personal
settings Chromium suite also passed with the S-9 Audit build.

```sh
for service in gateway registry authorization; do bash tools/distribution/qualify-ci.sh unit "$service"; done
FP_TEST_AUTHORIZATION_IMAGE=fuzzypeanut-authorization:6f7f1b24ff3c bash components/authorization/tests/run.sh
docker build --target web --build-arg FP_GATEWAY_IMAGE=scratch -t fp-0066-validation-web:local -f components/shell/Dockerfile .
FP_TEST_WEB_IMAGE=fp-0066-validation-web:local FP_TEST_BROWSER_IMAGE=fp-0066-history-browser:local bash components/shell/tests/run-contacts-sharing-count.sh ../contacts-import-and-settings/plugin.json
```
