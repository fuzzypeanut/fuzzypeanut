# Native application worktrees

The owner approved three sibling worktrees. Each was created from local main at `88638078bb667c7da331d537c815b8e3b58bb2ff`. Keep the PRD 0005 qualification checkout and persistent owner-dev separate from application work.

| Worktree | Branch | Ownership |
|---|---|---|
| `../fp-calendar` | `prd/calendar-native` | Calendar application, its database migrations, API, UI, packaging and tests. |
| `../fp-mail` | `prd/mail-native` | Mail application and its transport adapters, app database, packaging and tests. |
| `../fp-office` | `prd/office-documents` | Reserved for approved native Office integration. Frontend experimentation continues outside this repository. |
| Existing checkout | `prd/0005-contacts-starter` | Frozen Contacts package and controlled-development qualification. |

The commands used to create the worktrees were:

```sh
git worktree add -b prd/calendar-native ../fp-calendar 8863807
git worktree add -b prd/mail-native ../fp-mail 8863807
git worktree add -b prd/office-documents ../fp-office 8863807
```

Keep commits app-local. Share changes to contracts, Shell or common engines through narrow reviewed commits with a published dependency. Contacts recipient lookup and connected-device credentials are available on main after PRD 0005 controlled-development integration. Use the [downstream contract guidance](prd-dependencies.md#contacts-contracts-on-main). The Registry SDK compatibility fix remains independently reviewable as commit `68bb0e1`. Until delivery is qualified, Calendar retains manual attendees and local reminders. Office should take explicit dependencies on the applicable Files and shared editing contracts. When dependencies land, update each worktree from main through the normal Git workflow.

Give each disposable run its own Compose project, ports, secrets, package staging and database volumes or Kubernetes namespace and artifact inputs. Tag images by branch and commit. Avoid retagging owner-dev images from a worktree. Only the approved, signed integration build is deployed to persistent owner-dev. Use ordinary Git reviews and isolated tests for coordination.

The proposals are now in the application repositories: [Calendar](https://github.com/fuzzypeanut/calendar/blob/main/prds/Done/0012-calendar-proposal.md) and [Mail](https://github.com/fuzzypeanut/mail/blob/main/prds/Done/0011-mail-proposal.md).

## Integration qualification

Run the service suites of every application a shared change can affect before integrating it, not only the suites of the component that changed. Recipient discovery reached main at `c26b496` with the Authorization broker and per-application grant checks. The Files and Mail service suites were not rerun against that integration, and both then failed on main: their fixtures provided no recipient broker, Identity projection or workload admission, so grants returned 403, and one error code expectation for an unadmitted group had changed. Both suites were repaired on their branches with a test-only Identity stub and Authorization's real broker (`prd/files-native` `41073a5`, `prd/mail-native` `ae01abe`). The same gap probably affects the other applications that adopted recipient discovery. Make the affected-service suites a required integration gate, and record which suites ran and against which commit.
