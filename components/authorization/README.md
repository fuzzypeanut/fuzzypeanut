# FuzzyPeanut authorization service

The Rust service evaluates current installation, organization, user and group policy plus exact resource entitlements. Decisions deny by default and any applicable deny wins. Each check requires a short-lived EdDSA assertion for `fp.authorization` from an operator-approved issuer and scope. The proof binds the actor UUID, organization, action and complete resource reference. The API expects each operation to obtain a fresh decision.

Provision the `authorization` database with independent migration and runtime credentials. Run `fp-authorization migrate` as migration owner before serving. Mount the HTTPS key and certificate, PostgreSQL CA and URL file, and issuer policies under `FP_WORKLOAD_TRUST_FILE`. Configure the installation ceiling through `FP_INSTALLATION_CEILING_FILE`. The runtime credential can read policy snapshots. Invoke `fp-authorization install-policy ACTOR ORG EXPECTED_REVISION FILE` from the dedicated operator boundary for a validated snapshot change, compare-and-set revision, and metadata-only journal entry. At the same boundary, `fp-authorization carry-permissions ACTOR ORG PLUGIN RELEASE REPLACEMENTS` makes the replacements that the installer carries over in an update ([PRD 0102](../../prds/Todo/0102-plugin-permissions.md#updates-by-the-installer)).

The pinned issuer fixture tests proof verification and synchronous policy changes. Attested delegation issuance, real administrative workflows, audit delivery and end-to-end revocation under degraded conditions stay open. [Contract](../../contracts/identity/v1.md) · [Acceptance](../../prds/Done/0002-identity-authorization-audit.md)

The administrative application-access API requires `platform.application-access.manage` on the organization resource through the existing installation, organization and actor policy checks. It can assign existing permission-bearing application groups and change exact allow entitlements for another member. Role changes cannot introduce an effective entitlement the administrator lacks. An administrator must hold the exact permission and resource to issue that entitlement. The service checks the policy revision under lock and commits one actor-attributed journal entry and receipt per successful change.

An entitlement names either one member (`actorId`) or one group (`groupId`). A group entitlement grants its exact allow or deny rule to the group's current members, so adding an account to the group grants it, and removing the account revokes it on the next check. Group entitlements are installed only through the operator policy path and cannot carry `platform.` actions. Installation and organization ceilings and every applicable deny still apply. A group named by an entitlement cannot be removed. The complete-suite installer uses one to give every member of `members` the seven applications' routes.

The API also gives a permission of an installed plugin to a member or a group, and withdraws it. A withdrawal applies to the next request. When the Registry reports that a plugin was uninstalled, its access is set aside: it counts for nobody. Its connections to other applications are set aside as well. At the next installation the administrator answers once whether the same people get the access again and the connections return. A purge deletes both. A refusal stays in force until the purge.

Role-definition editing covers groups whose rules concern only application permissions and that the administrator does not hold. New rules must fit both the installation and organization ceilings. For a role that members hold, adding an allow or removing a deny also requires the administrator to hold that action, and the change is refused if any holder would gain an entitlement that neither they nor the administrator could reach before. Editing an assigned role changes every holder's access at once. Administrative permission rules, group entitlements and the sharing directory stay under the protected operator policy path.

## Server appearance

Before creating an organization, run
`fp-authorization install-policy --preview ACTOR ORG 0 FILE [DISPLAY_NAME]`
at the same operator boundary. It validates the proposed policy and lists the
inherited server appearance, including the theme, font and override lock.
An unset default appears as `null`. The preview creates no membership, policy
or journal entry. An existing organization or a nonzero revision is refused.

Run the command without `--preview` to create the organization. Creation prints
the current inheritance and server appearance revision before the write, even
if the default changed since the preview. Check the command's exit status for
success. The new organization inherits the live policy without storing a copy.
Updates to existing organizations keep their previous output.

Authorization stores an optional installation-wide appearance default. A new
installation or upgrade starts at revision zero with no default. The internal
`GET` and `PUT /internal/v1/authorization/server-appearance` operations require
a current `platform.settings.server.manage` grant on the exact organization
resource named by `FP_SETTINGS_ADMIN_ORGANIZATION`. Compose and Helm use the
installation organization. Absent configuration disables administration.
Operators must authorize the action in the installation ceiling and policy.

PUT takes `revision`, a UUID `requestId` and `appearance`. Supply a validated
theme in `branding` and a boolean `allowOverrides`, or set `appearance` to null
to remove the server policy. Include the unpadded base64url SHA-256 digest of
the exact body in the delegation's `command_digest`. GET and successful PUT
return `revision` and `appearance`. The existing member appearance route returns
the effective organization policy. The existing organization administrator
route still reads the saved organization policy. Server locks reject new
organization writes and preserve stored values for later restoration.

| PRD 0066 criterion | Acceptance in the PostgreSQL conformance suite |
| --- | --- |
| S-3, S-4 | Compare revisions atomically, replay identical writes, reject changed intent, retain one server value across restart and later organization creation |
| S-5, S-11, S-14 | Reject unauthorized, foreign and revoked server administration. Return only the member's effective policy |
| S-7, S-10 | Apply the lock on the next read and reject organization edits until the server policy permits them |

The native qualification job first runs the clean installation suite. It
then runs `components/authorization/tests/run.sh` with both
`FP_TEST_AUTHORIZATION_IMAGE` and `FP_TEST_AUTHORIZATION_UPGRADE_IMAGE`.
Build the latter from `8c82ea4058a0926a5377d0003d5c5f22ca35096e` for
migration 0016. The previous binary installs the policy with its operator CLI
and saves an organization theme through HTTPS. The new binary must preserve the policy, replay receipt and journal
through migration, a server lock, restart and removal of the lock.

Delivery of administrative changes to Audit remains separate work.

## Access for background work

An application asks `POST /api/v1/authorization/application-access/check` which of 1 to 100 members may use one of its routes now, with its own workload key and the scope `authorization:application-access` ([PRD 0098](../../prds/Done/0098-background-access.md)). The organization and plugin come from the key's admission. A workload pinned in the trust bundle needs that scope there and an entry in `FP_SHARING_DIRECTORY_ADMISSION_FILE` that names it as `issuer`. Identity confirms that the accounts are enabled, so the sharing directory's Identity settings must be present. Without them, or when Identity or the policy cannot be read, the service answers 503 and never a partial list.

## Mark of the data

`POST /api/v1/authorization/data-mark` tells an enrolled workload the value of `FP_DATA_MARK`, 64 lowercase hexadecimal digits that the installers change when they put older data back ([PRD 0103](../../prds/Todo/0103-ai-capability.md)). Without the variable the service answers 503 to this question only.

## Holds on a member's access

`access-holds` and `access-holds/check` tell an application whether a member's access lasted without a break ([PRD 0103](../../prds/Todo/0103-ai-capability.md)). A trigger copies each changed policy into `access_hold_policy` while somebody has an open hold in the organization. The service compares each copy with all open holds and deletes it, before it answers and once a minute. Ended holds stay in `access_hold`, one row for each time that a member's access ended, so the table grows slowly. Only a purge of the application's data deletes them. Both operations need Identity and `FP_DATA_MARK`, and answer 503 without one of them or while copies are left.

## Records for Audit

Authorization delivers the records about grants between applications and refused calls ([PRD 0100](../../prds/Todo/0100-application-services.md)), and what the installer changed in the permissions, to Audit when `FP_AUDIT_ORIGIN`, `FP_AUDIT_CA_FILE`, `FP_AUDIT_ISSUER` and `FP_AUDIT_KEY_FILE` (an Ed25519 PKCS#8 PEM writer key that Audit trusts with `audit:write`) are set. A part of them is an error at the start. Without them, and while Audit is away, the records stay in `service_event` or `policy_operator_journal` and nothing deletes them. A record that Audit itself refuses (HTTP 400, 409, 413 or 422) is set aside, so that the others go on. It stays in its table with `refused_at` and `refusal`, the log names its ID and how many are set aside, and it is sent again after a day. A refused key or an absent Audit sets nothing aside: all records wait. During an update an Audit of the earlier release refuses the new fields, so the records of that time arrive a day later. The installers provide the writer key `owner-authorization-audit`.

## Scoped group membership

An authorized application can submit `POST /api/v1/authorization/group-membership/check` with its current Gateway-issued application route delegation. The request contains the exact Authorization check and one to 32 stable group IDs. Authorization derives the canonical account from the proof. Applications cannot select another account or enumerate a directory. It returns only matching requested group IDs and the current policy revision.

Configure `FP_GROUP_CHECK_POLICY_FILE` as a private read-only operator file containing an array of entries. Each entry binds `organizationId`, `action`, the exact `resource` from the application route, and allowed `groupIds`. All IDs in a request must appear in a single matching entry. The default is deny. A missing or malformed configured file fails closed. Configure separate entries for approved Mail, Documents, Files and Calendar installations as needed. Use group IDs from the authoritative organization policy and grant no group-administration permission.

The service rereads the operator file and checks membership and route access against the same current policy snapshot on every request. Call with an unexpired delegation for the application operation, check again on the next request, and fail closed for group-derived access when the authority is unavailable. Do not persist matches or use them as proof for another operation. [Authorization OpenAPI](../../contracts/authorization/v1.openapi.json)

## Settings permissions

Fresh Compose and Helm installations grant the first installation administrator three independent actions on the exact bootstrap organization resource owned by `fp.authorization`. The actions are `platform.settings.server.manage`, `platform.settings.organization.manage` and `platform.settings.diagnose`.

In a new organization, `install-policy` gives the latter two to every member who may use `platform.application-access.manage` on that organization under the supplied policy. The command and its preview list each of these members under `settingsAdministrators`, with the permissions the member received (`granted`) and every default that was left out, with the reason (`skipped`): `DENIED` by the file, `RULE_IN_POLICY` when the file already has a rule for this member and action, or `WOULD_ENABLE_OTHER_GRANTS`, described below. The installation ceiling must allow the actions too. To withhold one, deny it in the first policy file at the organization, group or member level, or in a member's rule. A default is also left out for everybody when the file does not allow the action for the organization but already has an allow rule for it, or for organization settings an entry in `organization_settings_grants`: allowing the action would switch those on. Allow the action for the organization in the file if you want them.

An organization that already exists keeps its policy, also on an update of the platform. Its administrators do not receive these permissions. To give them, start from the organization's current policy (`organization_policy.snapshot`) and its revision, add the following, and run `install-policy` with that revision:

1. Both actions to `organization.allow`, and to `scopes.allow` of each administrator in `members`.
2. For each administrator and action, an entry in `entitlements`:

```json
{"actorId": "ADMINISTRATOR_ID", "effect": "allow", "action": "platform.settings.diagnose",
 "resource": {"organizationId": "ORG", "owner": "fp.authorization", "type": "platform.organization",
              "id": "ORG", "capabilityVersion": "1.0.0"}}
```

The installation ceiling (`FP_INSTALLATION_CEILING_FILE`) must allow both actions as well. Every later `install-policy` stores the file as written, so leaving a grant out withdraws it.

Never infer server authority from a role name or application access. Check server authority against the installation's trusted administrative organization, never a caller-selected organization.

Operators can withdraw each entitlement independently. Existing policy snapshots are unchanged.

Applications call `POST /api/v1/authorization/settings/check` with the Gateway's interactive route delegation and the exact route check. [The contract](../../contracts/authorization/v1.openapi.json) accepts three permission selectors.

| Selector | Additional entitlement | Target |
| --- | --- | --- |
| `server` | `platform.settings.server.manage` | Installation, from the configured administrative organization only |
| `organization` | `platform.settings.organization.manage` or a bound application administration permission | Delegated organization, limited to the bound application for the latter |
| `diagnose` | `platform.settings.diagnose` | Required `memberId` in the delegated organization |

An operator can preserve an application's existing administration grants when moving to settings v1. In that organization's policy, name the exact settings and administration routes from the approved manifest. This example binds an existing Notes grant.

```json
{
  "organization_settings_grants": [{
    "plugin": "org.example.notes",
    "settings": {"routeId": "notes", "action": "org.example.notes.use"},
    "administration": {"routeId": "manage", "action": "org.example.notes.administer"}
  }]
}
```

Use `install-policy` with the current revision and the full policy. The installation and organization ceilings must permit the organization settings action and both routes. Preserve the existing route entitlements. The binding grants no platform action. It requires both live route permissions in this organization and the administrative Gateway. An explicit denial of the organization settings permission still wins. The binding never applies to another application, server administration or diagnosis.

Enable a binding only after all Authorization replicas support it. Before rolling back to an older binary, remove the field through the same policy command. Older binaries reject unknown policy fields. Removing a binding or withdrawing the administration route immediately ends access through that binding. A separate organization-wide grant remains independent.

Set Authorization's `FP_DELEGATION_ISSUER` to Identity's admitted delegation issuer and `FP_SETTINGS_GATEWAY_ISSUER` to the administrative Gateway's Identity signer. The two must be distinct. Compose and Helm use `owner-delegate` and `owner-admin` respectively. Without both, server sign-in policy access, application settings administration and diagnosis are refused. A workspace delegation for the same actor and route cannot exercise these grants. Ordinary application and personal requests continue to use their existing route checks. Only server checks also require `FP_SETTINGS_ADMIN_ORGANIZATION`. Workload and device proofs cannot authorize these operations.

In Rust, pass `SettingsPermissionCheck { check, permission: SettingsPermission::Server, member_id: None }` and the route proof to `Client::check_settings_permission`. Use `Organization` for organization management or `Diagnose` with a target member. Continue only on a successful `Decision::Allow`. Repeat on every request, including replay. The check reads the current route grant, separate settings grant and diagnostic membership together. It conveys no platform mutation authority. The application still enforces the [settings contract](../../contracts/settings/README.md#settings-v1-http-contract), including audit and privacy.

For a settings reference that depends on a group grant, first authorize the diagnostic view as above. Then call `POST /api/v1/authorization/settings/diagnosis/group-access` with the same proof, route `check`, target `memberId` and the 1 to 32 distinct `groupIds` that grant access to this reference. In Rust use `Client::check_diagnosis_group_access`. In the operator's `FP_GROUP_CHECK_POLICY_FILE`, one matching route entry must admit every candidate ID and explicitly set `"settingsDiagnosis": true`. With a single candidate, an allowed result tells the application that the target belongs to that group. Enable this only for groups whose membership may be disclosed for diagnosis. An authorized diagnostic caller can also distinguish unadmitted candidates (403) from an admitted check (200). Existing entries allow only current-member lookup.

The check requires the administrative Gateway, the administrator's diagnosis permission and both members' current route access. It returns an authorization decision with the policy revision and expiry. Only `allow` confirms that at least one candidate grant applies. Keep the reference hidden on denial or error. Never send the administrator's own groups for another member, cache a decision, or use it to access the underlying resource. The application still audits the diagnostic view.

An application compatibility run with the pinned platform and its built Authorization image can run `(cd "$FP_PLATFORM_DIR" && bash components/authorization/tests/run.sh)` with `FP_TEST_AUTHORIZATION_IMAGE` exported. The fixture uses disposable PostgreSQL and HTTPS. `bash contracts/conformance/run-sdk-https.sh` also exercises the generated clients.
