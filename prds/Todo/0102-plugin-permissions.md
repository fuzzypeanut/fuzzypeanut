# PRD 0102 — Permissions come from the installed plugins

Status: **In progress.** PP-04 is on `main` for 1.0.0. PP-01, PP-02 and PP-03 are on the branch `feature/0102-plugin-permissions` and wait for the release of 1.0.0. PP-05 is a [plan](#plan-for-the-first-split) for later. See [progress](#progress).

**Direction from the owner, 2026-12-29:**

> plugins should also `PROVIDE` permissions, you shouldn't have "Can Send Mail" as a perm unless you've the mail plugin installed

## Progress

| ID | State | Evidence |
| --- | --- | --- |
| PP-01 | Implemented, tested | Unit tests of the Registry, Gateway and Authorization. Browser test of the source installation (`components/shell/tests/source-install.mjs`): each organization lists only the permissions of its own plugins. |
| PP-02 | Implemented, not qualified | `components/authorization/tests/permission_lifecycle.py`, and the browser test of application access: withdrawn from a member and a group within 5 seconds. An installation with Compose and one on Kubernetes are open. |
| PP-03 | Implemented, not qualified | The same lifecycle test, `components/registry/tests/source_install.py` for the events, and the browser test of the source installation: disabled, set aside and returned, replacement refused, declined and given later. Compose and Kubernetes, with Authorization stopped, are open. So is the upgrade of an installation with earlier uninstallations and purges. Grants between applications follow the same rules on the [joint branch](0100-application-services.md#when-0100-and-0102-are-joined). |
| PP-04 | On `main` | Acceptance on a fresh suite is open. |
| PP-05 | Plan only | [First split](#plan-for-the-first-split) |

Known limits:

- An uninstallation that an operator made with the command line before this change is not reported afterwards, because the Registry cannot tell it from a step of an interrupted update. The old access works again when that plugin is installed again.
- If what a rollback returns would exceed the limits of the policy, nothing returns and no page says so.
- Application access answers with at most 500 members and all groups. If the answer exceeds 1 MiB, the page does not load, and access can be withdrawn only by the operator.
- A replacement gives nothing if another plugin, whose ID continues the ID of the first, also uses the earlier permission. Nobody gets access then.
- If an application is disabled while its replacement is offered, giving the access is refused with `409` and a general message.
- A change of connections alone does not raise the revision of the policy. So a page that was open before a later uninstallation can answer the later question, if that uninstallation changed no access of people. A yes returns only confirmed connections. A no deletes them for good.
- When an administrator declines a replacement, only the receipt of the access change records it, not the policy journal.

The release notes of the version with this PRD must say the first and the second.

Condition for the first official split of a permission: the installer carries the replacement over in an update. This is implemented and not qualified: a full update on Compose and Kubernetes, and one that fails and is rolled back, are open.

## Updates by the installer

An update carries access to a replaced permission over without a question only if the new permissions together allow no more than the earlier one did. The Registry decides this from the two signed packages, for the whole package or not at all (`carry_over` in `components/registry/src/manifest.rs`):

- Every route of a new permission was served before by one approved route of the earlier permission, with the same methods. A narrower route of the earlier permission still exists.
- The new permission did not exist before. AI tools and other registrations that name it named the earlier one.

Then:

- The plan shows the application, both permissions and the number of groups and members. With a published release this comes before anything stops. In a source checkout it comes after the backup and before the first application is replaced, because the packages are signed there during the update.
- The access is carried over before the first application is replaced, only as the plan showed it, and once. Who has the earlier permission at that moment gets the new one, for the routes that they had. Refusals are copied. What was set aside or withdrawn stays so.
- Authorization records it in `policy_operator_journal` with the operator `fp.installer`, the package and the pairs. **Audit** shows that it happened and to which application (migration 0034).
- An update that fails restores the databases, and with them the earlier access.

Everything else is left to an administrator: a permission that allows more, one that the ceiling or the organization refuses, a policy without room, and a report to Authorization that is still on its way. The update succeeds, gives the new permission to nobody, and names the application and **Manage plugins**. It never waits for an answer. A disabled application is reviewed when it is enabled.

Open:

- The owner has not confirmed that the installer may do this without an administrator, nor that an update which nobody watches may do it too. The decision is in one place, `carry_access` in `tools/installer/suite.sh`.
- The owner has not confirmed that an update may succeed although a new required permission waits for an administrator. Nobody can use the functions behind it until then. Before this change such an update was rolled back.
- After a rollback, an earlier "no" to a replacement is forgotten with the restored database. A later update may then carry it over, which gives no more than the people have.
- The rule compares routes. What an application allows inside a route is not visible to it, so the review of a split must check that.
- A release must list all earlier names of a permission in `replaces`, or an update that skips a release finds no predecessor.

## What exists

The base is right. A signed manifest defines a permission below the plugin's own ID with a description, and the installation review shows it. The policy admits only permissions below that ID (`0015_application_actions.sql`). The rest does not follow. Read in the code on 2026-12-29, before this PRD was implemented, not tested.

| Point | Today |
| --- | --- |
| Application access page | The administrator types the permission, owner, resource type, resource ID, capability version and the member's account ID. An unknown permission is refused, but only with a general message. One of an uninstalled plugin that was admitted before is accepted. |
| Group permissions page | Raw IDs, without description or application |
| Disable and uninstall | The Registry refuses the plugin's routes, so nothing can be opened. The policy is not changed: **no code removes an admitted permission, a role rule or a group's access**. |
| Install again | The old access of the group works again without a decision, also when the administrator leaves "allow members" off |
| Upgrade that drops a permission | The old one stays in the policy |
| Taking access from a group | I found no operation for it. The installation gives a group access to a route, and the Shell can withdraw only rules of a role and access of one member. |
| Installer | `tools/installer/configure.py` names the permissions of the seven applications itself. It always installs all seven, so there is no installation with fewer. After one is uninstalled, its names stay in the operator's list. The list leaves out `org.fuzzypeanut.calendar.administer`, which Calendar's package defines, so a new suite gives nobody the right to manage rooms. `org.fuzzypeanut.calendar.read`, which no longer exists, is filtered out by hand. |

## Requirements

### Lists instead of typing [PP-01]

The administration shows only permissions of plugins that are installed in this organization, grouped by application, with name and description. The administrator chooses the permission, the member and the group by name. The ID is under technical details. Route, resource type and version follow from the manifest and are not shown as fields. Platform permissions stay in their own group and with their present limits.

The manifest gets an optional short **name** for a permission, such as "Send mail". Without it, the description is shown.

### Taking access away [PP-02]

An administrator can withdraw a group's access to a permission on the same page. It takes effect within 5 seconds.

### Life of a permission [PP-03]

| Event | Rule |
| --- | --- |
| Plugin disabled | Grants stay but have no effect. Pages show them as "disabled". Enabling restores them. |
| Uninstalled, data kept | Grants are set aside. They have no effect, no list shows them, and nobody can be given them. |
| Installed again | The review shows what was set aside and asks **once** whether to restore it. Without a yes, nobody has access. |
| Purged | Grants are deleted. Audit keeps its records. |
| Upgrade adds a permission | Nobody has it until the administrator decides in the review |
| Upgrade splits or renames one | The manifest names the old permission. The review proposes the new ones for the same people, and the administrator confirms. |
| Upgrade removes one | It is set aside, and comes back only through a rollback |
| Grant between applications (0100) | The same rules, for the provider and for the user |

A purge and an uninstall must reach the policy even if Authorization is down at that moment. Until then the Registry refuses the routes, as today.

### The installer reads the packages [PP-04]

It takes permissions, routes and the choice of members or administrators from the signed manifests. No name of an application's permission stays in its code.

### Finer permissions [PP-05], proposal only

Most applications have one permission for everything. A split needs a route of its own for each permission, a check in the application, pages that hide what is not allowed, and the upgrade rule above. The first grant must keep what people can do today.

| Application | Today | Would make sense |
| --- | --- | --- |
| Mail | One for reading, sending and organizing | Read and organize; send; connect an own mail account; manage routes (0099) |
| Calendar | Personal; manage rooms and equipment | Share with others; invite people outside |
| Contacts | One | Export; share |
| Files | Workspace; administration | Share with others |
| Documents, Spreadsheets, Presentations | One each | Share with others |

"Read" without "send" is the only split with a clear use so far. "Share" should be decided once for all applications.

#### Plan for the first split

Mail, into two permissions. It is not implemented here and needs its own PRD in the Mail repository.

| New permission | Name | Opens |
| --- | --- | --- |
| `org.fuzzypeanut.mail.read` | Read and organize mail | Reading, searching, folders, labels, drafts and rules |
| `org.fuzzypeanut.mail.send` | Send mail | Sending now, sending later, and sending for other applications |

Today both are `org.fuzzypeanut.mail.mailbox` on the one route `mailbox`.

1. Mail gets a separate route for sending (today `/send`, `/submission/retry`, `/invitation/respond` and the messages of `/scheduling`), and checks the permission in its service. Background sending asks for the permission directly before each transmission.
2. Without "Send mail", Mail hides its send controls and says why. A draft stays possible.
3. Both permissions name the present one in `replaces`, so the review proposes both for everyone who has Mail today.
4. The installer must carry the replacement over in an update (see the known limits above). Otherwise an update takes Mail away from everybody.
5. Order: the platform with this PRD first, then a Mail release with `sdks` raised to it.

## Before 1.0.0

| | Repair | Contract | Size |
| --- | --- | --- | --- |
| 1 | The installer reads permissions from the packages and gives the administrator the ones marked optional, Calendar's included (PP-04) | None | Small, installer and its tests |
| 2 | Group permissions show application and description. Application access offers lists for permission and member. | **One new read operation**: no answer of the platform gives this page the installed permissions with their descriptions, or the members with names. The descriptions are in the Registry. | Medium: Registry, Gateway, SDK, Shell, browser tests |

If only one fits, take the first: it is the smaller one and repairs a right that nobody has. The second improves pages that ordinary installations rarely need, because every member can open all seven applications.

The rest follows after 1.0.0: PP-02 is medium, PP-03 is large (policy migration, lifecycle, review pages, recovery), and each split in PP-05 is medium in its own application. Before PP-03, the documentation should say that uninstalling keeps the grants.

## Follow-ups after 1.0.0

**Enabling again should show the optional permissions that the plugin had.** The review starts with every optional permission unticked and does not say which ones the plugin had before it was disabled. An administrator who only confirms takes them away. For AI, Calendar and Files, the permission to administer the application is optional, so its administration then answers 403. The review should tick what the plugin had, and mark a permission that is new in this release. The administrator can still untick each one. Found on 31 December 2026 in the joint run of PRD 0103, with AI. For Calendar and Files it follows from their manifests and was not tried. In the code: `select()` in `components/shell/src/PluginInstallations.svelte`. Open: whether the Registry names the earlier permissions in its list of releases, or the Shell reads them from another answer.

## Acceptance

| ID | Evidence |
| --- | --- |
| PP-01 | Browser: two organizations with different plugins see different lists. Nothing can be typed. A permission without a name shows its description. |
| PP-02 | A group loses access within 5 seconds while a member works |
| PP-03 | Each row, on Compose and Kubernetes, with Authorization stopped during uninstall and purge, and with a rollback |
| PP-04 | A fresh suite: the administrator can manage rooms and storage, a member can not. No application permission is named in the installer. |

## Questions for the owner

| No. | Question | Recommended answer |
| --- | --- | --- |
| 1 | What happens to grants when a plugin is uninstalled and later installed again? | Set aside, and restored only after one confirmation. Purge deletes them. **Provisional answer, 2026-12-30: as recommended.** |
| 2 | Which part before 1.0.0? | Repair 1. Repair 2 only if it does not delay the release. **Provisional answer, 2026-12-30: repair 1 only.** |

The owner has not confirmed the provisional answers yet.
