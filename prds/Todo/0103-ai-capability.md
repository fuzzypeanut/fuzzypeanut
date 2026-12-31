# PRD 0103 — AI as a capability that a plugin provides

Status: **In progress since 2026-12-30**, on branches, together with [0099](0099-mail-plugin-routing.md) to [0102](0102-plugin-permissions.md). Nothing of it is merged before 1.0.0 is released. It replaces the plan in [0060](0060-ai-roadmap.md). Only the two sentences below are the owner's. Everything else is a proposal, and the [questions](#questions-for-the-owner) are answered provisionally with the recommended answers.

**Direction from the owner, 2026-12-30:**

> so a couple things; I think this blurs well into the "Plugin exposes capabilities" stuff we're currently doing. I think we should either provide a company wide model, or (if admin approves) allow users to imput their own models

> I want 0060 done as part of the plugin prd's as well, as I see them all together

## The idea

A plugin named **AI** offers one interface, for example `fp.ai.text-generation`. Documents, Mail and others use it like any other interface of [0100](0100-application-services.md). They know no model, no address and no key. Without the plugin, every application works as it does today and shows no AI command.

| Word | Meaning here |
| --- | --- |
| AI plugin | The provider plugin. It holds connections, keys and limits, and talks to the model. It is optional and has its own repository and database. |
| Company model | A connection to a model server that an administrator set up for the organization |
| Own model | A connection that a member set up with their own key, for themself only |
| Inside, outside | Inside: the operator's list says that the organization runs the server and that it passes no text on. Outside: every other one, also a listed server without that statement, for example a private proxy to an outside service. |

## What exists

Nothing calls a model today. There are [ADR 011](../../docs/ai-adr.md), a [preliminary contract](../../contracts/ai/v1.md) and a hook in the TypeScript SDK that shows "Work with AI" only when a provider is there. Mail promises in its README that message content is never sent to AI providers.

Two things can be reused. Mail already lets members enter a server and a password: it seals the password with a key of the workload, checks every address, and allows private servers only if the operator listed them. And the Shell can open a page of one plugin in a dialog over another, in the contract for [0101](0101-insert-content.md) (`contracts/content-picker-v1.md`, on its branch).

## One mechanism [AC-01]

**Recommendation: the AI plugin is an ordinary provider on the 0100 registry.** Finding, selecting, granting and calling are not built a second time.

| Of ADR 011 and the AI contract | Proposal |
| --- | --- |
| AI is optional, no GPU, account or internet is required, no weights in our images | Stays |
| Selected content only, no silent change from local to outside, no stored prompts by default, checks outside the model, output is untrusted | Stays, and is made concrete here |
| Reserved names below `fp.ai.` | Stay reserved. Only `fp.ai.text-generation` gets a contract now. |
| `fp_ai` as a service of its own with an optional profile in Compose and Helm | Replaced by an installable plugin |
| Fixed addresses below `/api/v1/ai`, and a separate discovery of capabilities | Replaced by the plugin's route and the provider list of 0100 |
| Provider admission for each model service | Replaced by connections inside the AI plugin. A model server is no plugin. |
| Rules for background use | Replaced by the grants of 0100 |
| Classification labels, rules for each group and model, cost reservation | Not in the first version |

An organization uses **one** AI plugin at a time, selected on the existing [providers page](../Done/0054-capability-provider-administration.md). Another publisher can offer a different one. ADR 011 and [specification 18](../../SPECIFICATION.md) get an amendment. It is provisional until the owner approves it.

**Selecting it.** 0054 made the page for packages with a provider declaration, which an application cannot have. The page therefore also offers applications for an [interface of the platform](../../contracts/plugin-manifest.md#selecting-an-application-for-an-interface). An administrator always selects, also if there is only one AI plugin. After its installation and in its settings, a sentence leads to the page. The selection follows updates of the plugin by the same publisher, and ends with the uninstallation.

## Company model [AC-02]

An administrator opens the AI plugin's settings and adds a connection: name, address, key if the server needs one, and the model. **Test** sends a fixed sentence, never content of the organization. Several connections are possible, and one is the default.

- The first version speaks one protocol, the OpenAI-compatible one. It is tested with Ollama, with a second independent server, and with one outside service. "Compatible" is not enough to call a server supported.
- **Network access stays with the operator**, as for Mail. The operator lists private servers with exact address and port (`suite.sh outside-access model-servers`), and decides whether public addresses may be entered at all. The organization's administrator chooses within that. Public addresses can be entered only after the operator has stated the installation's own public addresses. On Compose the plugin's own check is the only barrier.
- **One list for all organizations.** `suite.sh outside-access model-servers` writes the same list for every organization. The plugin judges each organization's connections and services by that organization's own list, but two organizations with different lists are not tested on a real installation. The plugin's own tests have the second organization only as rows in the database.
- **Inside or outside comes from the operator's list**, not from the name or the address. FuzzyPeanut cannot see whether a server passes requests on. The settings say so.
- Address and service of a connection are fixed. A change makes a new connection, so nobody's approval moves to another destination.
- For an outside connection, another model or key can mean another company or account. A change ends the members' confirmations and pauses the grants until an administrator confirms again. The same happens when a connection changes from inside to outside.
- The [rules for addresses](#members-own-models-ac-03) below apply here too, except for the servers on the operator's list. A listed server has a name, a port and the addresses that the name may have. Any other answer is refused. A listed server that is inside may work without TLS only if the operator says so, and then it gets no key. One that is outside always needs TLS.
- Before confirming a connection, an administrator sees its full address and can test it. The test sends a fixed sentence and the key, and no text of a member.
- The key is sealed and never shown again. Members see name, host, model, and inside or outside. Whoever has a backup of the server also has what opens the key.

## Members' own models [AC-03]

**Off by default.** When an administrator turns it on, the page says:

> Members can then send content of this organization to a service that they chose, under their own contract with it. The organization cannot see, limit or delete what is kept there.

| The administrator decides | How |
| --- | --- |
| Who may | A permission of its own, given to groups or members as in [0102](0102-plugin-permissions.md). Nobody has it at first. |
| Which destinations | A list of services. The member adds only a key and a model. Entering **another address** is a second switch, also off. |
| Which applications | A list, empty at first |

Name and address of a listed service are fixed. A changed address is a new entry, and no key moves to it. Entries follow the rules for a member's address, so a private server is never one. Beside the key field stands the host, not only the name. Whoever manages the list chooses who receives the keys, and the page tells members so.

**What this cannot prevent.** The page for the administrator also says: every application that a member opens runs in that member's signed-in session. The list of applications and the window prevent mistakes. They do not stop a hostile application that was admitted, which could send text of its own with the member's key, or read the key while it is typed. Turn own models on only if you trust every installed application.

**The member's key**

- It is sealed with a key of the workload, bound to organization, member and connection. After saving, no page, answer, log, Audit record or export contains it. The member can replace or delete it.
- Administrators see that a member has an own model and at which service, never the key. They can delete it. No server operation returns the key, and none uses it for another member or for a grant.
- The operator of the server controls database and workload, and could read it. The page says this. It recommends a separate key with a spending limit at the service.
- It is used only for requests from this member's signed-in session. Generating text for a member is an operation for the browser only, so an application's server cannot call it.
- It is sent only to the destination for which it was entered.

**End of the approval**

| Event | Effect |
| --- | --- |
| The member loses the permission | No new request and no more pieces within 5 seconds. Requests with an own model have a route of their own that needs this permission, so the Gateway ends them. The key is deleted when the plugin next asks as described [below](#a-hold-on-a-members-access). |
| An administrator switches own models off, or deletes a service or an address in the settings | The same, but here the AI plugin itself ends the running answers ([AC-06](#answers-stopping-and-limits-ac-06)). The affected keys are deleted at once, and turning it on again does not bring them back. |
| The operator's list no longer permits a service for members | The members' keys for it are unusable at once, and the AI plugin ends the running answers. The keys are deleted later, as described [below](#a-service-that-leaves-the-operators-list), so that a mistake in the list costs nobody a key. |
| An application is taken off the list | The AI plugin ends its requests in the same way. The keys stay. |
| Member leaves the organization, or the account is disabled | Unusable within 5 seconds, because the member's requests are refused |
| The same, a deleted account, or a lost permission | The key is deleted within a minute while the plugin runs, otherwise after its next start, and never used before that. Coming back does not bring it back. **Missing today:** the [0098](../Done/0098-background-access.md) answer tells only who may use the plugin now, so the plugin does not notice somebody who left and came back in between. This PRD needs the addition [below](#a-hold-on-a-members-access). Until it exists, own models are not released. The platform has no deletion of accounts today. |
| AI plugin disabled | Keys stay sealed and are not used. After it is enabled again, a key works only if its hold still stands. |
| AI plugin uninstalled with data kept | Keys stay sealed and are not used. The uninstallation takes the permission away ([0102](0102-plugin-permissions.md#life-of-a-permission-pp-03)), so the holds of all members end. After a new installation the switch for own models is as it was before, but nobody can use one until an administrator has given the permission again, which the review of the installation offers, and the member has entered a key again. The old keys are never used, and are deleted with the first answer about their holds, at the start or within a minute after Authorization answers. Purge deletes the keys. Own models are not released without 0102. |
| Backup restored, with `restore` or `rollback` of `suite.sh` | Own models are off, and all own keys are deleted. A member enters the key again. Every company connection, inside ones too, is unavailable to members and grants until an administrator confirms it again. The page lists the grants that then work again. The members' own confirmations are gone. |

Deleting here does not end the key at the service, and does not remove it from earlier backups. A backup holds the sealed keys and what opens them, so it must be protected like the keys. The page reminds the member to end the key at the service.

### A service that leaves the operator's list

The operator can take a service off the list on purpose or by mistake, and the plugin cannot tell which. So it stops using the keys at once and deletes them later.

| The list | Keys of the members for the service |
| --- | --- |
| Permits other servers or public hosts, but no longer this service | Deleted after 24 hours |
| Empty (permits no server and no public host, as after `outside-access model-servers off`) | Deleted after 30 days |

Without a list, or with one that it cannot read, the plugin does not start. So it uses no key and also deletes none until it runs again. Then it does what the table says.

- The time counts from the moment at which the plugin first saw the service missing. This moment is stored in the database, so a restart does not change it. If the list changes from one row to the other, the moment stays and the time of the new row applies.
- Because of the list, no key is deleted before the plugin has also run for 24 hours in which the service was missing and the list did not change. This running time belongs to the service and is stored too: a restart does not lose it, and any change of the list starts it anew. So an operator who writes the list again in steps, or forgets a service in it, has a day to correct it, also after the plugin was away. The wait holds for no other reason: a deletion by the member or an administrator, own models switched off, an ended hold, a restored backup and a purge keep their own times.
- Until then the member and the administrator see that the key is stored and not usable, and when it will be deleted. Both can delete it at once.
- If the service comes back before that, the key works again only if the entry is the same one with the same address, the member's [hold](#a-hold-on-a-members-access) still stands (the access was never lost), and own models were not switched off in between. The time then starts anew with the next absence.

### A hold on a member's access

A key must end with the access under which it was entered. Two things are easy to miss: the plugin was away, and the member lost the access and got it back. A message from Authorization to each plugin would need an address, a queue and a confirmation for every plugin. Instead the plugin asks, as it does for [background work](../Done/0098-background-access.md):

1. When a member saves a key, the plugin asks Authorization for a **hold** on this member's access to its route. It is a random ID, and the plugin stores it with the key.
2. The hold ends for good with the first change that takes the access away: the membership ends, a permission of the member, a group or the organization goes, or the account is disabled. Getting the access back does not bring the hold back. A new one has another ID.
3. The plugin asks about the hold before **every** use of a key, and about all holds at its start and once a minute. The question can name up to 100 holds. For each one the answer is **standing**, **ended** or **unknown**.

| Answer | The plugin |
| --- | --- |
| standing | May use the key for the next 4 seconds |
| ended | Deletes the key |
| unknown, an error or no answer | Uses the key for nothing, and deletes nothing |

**Longest time until a key is deleted:** one minute after the access ended, while the plugin runs and Authorization answers. Otherwise it is deleted with the first answer after that. Until then it is stored sealed, and not used.

| Rule | How |
| --- | --- |
| No change is missed | The database keeps each changed policy in the transaction of the change, whoever makes it, as long as somebody has a hold in that organization. A change of the organization's name or appearance is none. Authorization compares each kept policy, in order, with the holds of **all** plugins in the organization and deletes it in the same transaction. It does so before it answers, and by itself once a minute. |
| A long list of changes | It is worked off in parts, and each part is final. While something is left, there is no answer. |
| A hold is opened while the policy changes | One waits for the other. A hold is opened under a lock on the policy, after the kept ones were compared. |
| The operator's ceiling | It is a file and no part of the policy. Authorization checks all holds against it at each start, before it answers the first question. |
| An interruption counts, even a short one | A hold that ended stays stored as ended, however late the plugin asks. It goes when the plugin's data is purged. This covers somebody who left and came back, was removed from a group and added again, or was switched off and on. |
| The plugin was disabled or away | Nothing waits for it. Its first question tells everything. Disabling the plugin does not end a hold. |
| Disabled account | Identity counts how often an account was disabled. The hold remembers the number from the same answer that said that the account is enabled. An account that no longer exists ends the hold. |
| Restored backup | The hold also remembers the [mark of the data](#after-a-restored-backup). After a restore every hold has ended, because the data does not know what happened since the backup. Without a mark there is no answer. |
| What a plugin learns | Only about its own organization, its own routes and permissions, and members that it names itself. A hold of another plugin is unknown to it, like one that never existed. |

An answer that is being written with an own model asks at least every 2 seconds, as for the connection. For "unknown" the page says that the key cannot be used, and offers to enter it again or to delete it.

This is a question for every plugin that keeps something for a member, not only for AI.

With [0102](0102-plugin-permissions.md) an uninstalled plugin loses its permissions, so its members' holds end, and their keys are deleted after a new installation. **Without 0102 nothing takes them away today:** the holds would stand, and an old key would work again. So own models are not released without 0102. An uninstallation by command line before 0102 is not reported to Authorization later, which does no harm for the same reason. The replacement of an application in an update of the platform is no uninstallation. A release that replaces the permission of the route, or changes the version of the route, ends them too, although nobody lost access. The AI plugin should therefore keep both. If it cannot, its page tells the member why the key must be entered again.

Contract: `openAccessHolds` and `checkAccessHolds` in [Authorization](../../contracts/authorization/v1.openapi.json).

### After a restored backup

The restored data cannot say that it is restored. So the installation has a mark that is not part of a backup (`FP_HOME/data-mark`). `install` creates it. Every `restore` and `rollback`, also the one of a failed update, makes a new one **before** it puts any old data back, and never takes one from the backup. A failed update is no exception, because the new release may already have run for some minutes, and somebody may have deleted a key in them. Whoever puts a database back by other means runs `suite.sh renew-data-mark`. The plugin asks Authorization for the mark with its own key each time it starts (`/api/v1/authorization/data-mark`), and keeps the last mark that it handled in its database. If the two differ, or its database has data but no mark, it does what the table says, in one transaction, before it answers anything. Without a mark it does not start.

**Addresses that a member enters**

The request goes out **from the server**, not from the member's computer. A model on the member's own laptop is therefore normally not reachable. The page says so before the member types an address.

- Only `https` on port 443, a host name, no user or password in the address, and a certificate that is valid for the name.
- All addresses behind the name must be public. Loopback, private, link-local, shared, reserved and metadata addresses are refused, also in IPv6 forms that contain an IPv4 address. The connection goes to the checked address, and every new connection is checked again.
- The installation's own host names and public addresses are refused, whatever name leads there. The operator states these addresses. Every server on the operator's private list is refused too. A member never gets a private server this way, not even the company's.
- **Redirects are not followed**, for any connection. No proxy settings are taken from outside.
- Errors have a few fixed codes. They contain nothing that the server answered, and do not say what exists in the internal network. Tests are limited in number.
- Size, time and count of answers are limited as for every connection.

On Kubernetes a network policy is the second barrier. On Compose the plugin's own check is the only one until the installation has a filter for outgoing connections. The first release of own models should offer **only the list of services**. Free addresses follow later, and only where the second barrier exists and the operator stated the installation's addresses.

## Which model, and what the member sees [AC-04]

| Situation | Model |
| --- | --- |
| Only a company model | The default connection. The member can choose another company connection if there are several. |
| Own model allowed and set up | The company model stays the default. The member can choose their own for one request, or as their preference. |
| The chosen one fails or is withdrawn | An error. The member chooses again. **Nothing changes to another model by itself**, not even to another one inside. |
| The administrator allows no outside service | There is none to choose |

The window shows, before it sends anything: the exact text that will go, the destination, the model, whether it is inside or outside, and whose connection it is. The button names the destination, for example "Send to Example AI". The first use of an outside destination asks once for confirmation, and again for a new connection or after a change of its model or key. The server checks that the request names the connection that was shown. If it is no longer valid, nothing is sent.

## Work without a member [AC-05]

Example: suggesting a queue for mail to support@. Such work uses a **company model only**, never a member's.

- An administrator confirms a 0100 grant for one application and one connection. The connection is the grant's destination, so another connection needs another grant. The confirmation says inside or outside, and that content from people outside the organization goes there. It also says that the grant fixes application and connection, not the content: the application decides which text it sends.
- This work has an operation of its own, which accepts company connections only. The AI plugin offers no own model as a destination, and shows a connection that an administrator has to confirm as unavailable. It checks connection, revision and grant before it sends content and at least every 2 seconds while it works, and the grant again before it returns a result.
- The answer has a fixed form, for example one of the labels that the application sent. Anything else is an error.
- It is a **suggestion** beside the message. A person confirms it. Sorting without that confirmation is not in this PRD.
- Withdrawal ends it within 5 seconds, except for content that has already been sent.

## Answers, stopping and limits [AC-06]

**A member's request needs no change of the calls between servers.** The AI plugin's window calls its own route. The Gateway already passes answers on in pieces there, and checks session, right and route every second.

| Point | Proposal |
| --- | --- |
| Stop | The window ends the request, the Gateway closes the connection to the plugin, and the plugin must then close the one to the model. A Stop command with the request's ID covers a closed connection that nobody notices. The service may still charge for what it did. |
| End of the answer | A last piece says complete, stopped or failed. Without it, the text is shown as incomplete. |
| Time | First piece 60 seconds, silence 30 seconds, whole answer 5 minutes. A local server that must first load its model can need longer, so the administrator can raise the first value up to the Gateway's 5 minutes. |
| End of an approval | The Gateway ends an answer after sign-out, a lost right to the route, and when the plugin is disabled. It does not know the rest. So while an answer runs, the AI plugin checks connection, switch, service and application itself, at least every 2 seconds. If one is no longer valid or cannot be checked, it closes the connection to the model and ends the answer. |
| One budget | The AI plugin counts every request once, at its start, for member, organization and connection together. The pieces do not count again. Each place in the Gateway's limits still applies. |
| Lost connection | No automatic repetition. The member starts again. |

**From server to server** there are no pieces today. By grant, the Gateway holds an answer until it is complete, for at most 20 seconds, with 8 calls at once for each provider. Longer work therefore starts a job with one call and fetches the result with later calls. The job has an ID, so a repeated start does not pay twice. It belongs to its grant, and only a call with the same grant can fetch it. The input is kept only in memory: after a restart the job has failed and is not sent again. The result is kept for one hour, so that it is not lost with a lost answer. The application deletes it earlier when it has stored it. Nobody tells a provider that a grant was withdrawn, so the AI plugin asks regularly for the state of the grants of its jobs, and deletes the results when one is withdrawn or unknown. Pieces between servers would be an addition to the 0100 contract with slots of their own. No use in this PRD needs them.

## AI only proposes [AC-07]

- The answer is a proposal in the window. **Insert** or **Replace** is a click of the member, and the application then makes an ordinary change with that member's rights, which can be undone. Nothing is sent, deleted, shared or saved by the model.
- Content is untrusted input, a document as much as a mail. It can contain instructions to the model. No filter reliably prevents that, so the protection is that the model can do nothing: it has no tools, no key, no access to other content, and its answer goes only to the member who asked.
- The answer is shown and handed over as plain text. Links are not clickable, and nothing is loaded from elsewhere.
- The AI plugin stores no prompts and no answers, except a job's result as above. Audit gets time, member or grant, connection and result. It has no fields for the application and the sizes, so the plugin keeps these two in a table of its own. An outside service has its own rules for keeping data. The administrator can add a link to them.
- Tools come later, each as an operation of 0100 with its own confirmation.

## Simple limits [AC-08]

For each member and for the organization: requests at once, requests in a minute and requests in a day. For each request: size of the input and of the answer. For company models also a daily number of tokens for a member and for the organization. All have defaults, and the administrator can change them.

Each grant has limits of its own for a minute and a day, and also the limits of one member. All jobs of applications together get at most half of each limit of the organization: at once, in a minute, in a day, and tokens. Otherwise anybody who writes to support@ could use up everybody's day. Half is rounded down, but is at least 1, except for a limit of 0. So with a limit of 1 at once, a running job can take the only place. The settings say so, and recommend at least 2 when there is a grant.

Requests with a member's own model count for the limits of requests, but not for tokens, because the organization does not pay for them.

Before sending, the plugin reserves the largest possible use in one step, so two requests cannot both take the last place. Then it corrects the number with what the service reports. If nothing is reported, the reservation stays. **These are no amounts of money.** The dependable limit for money is the one in the organization's account at the service, and the settings say so. Prices, budgets, reports and exports come later.

## First slice people can use [AC-09]

| | Rewrite selected text in Documents | Summarize and draft a reply in Mail |
| --- | --- | --- |
| Content | Text that the member selected, usually from colleagues | Whole threads, often from strangers, with their personal data |
| Hostile instructions | Possible | To be expected: anybody can write a mail |
| Result | Replaces the selection, undo exists | A summary that can mislead, and a draft that goes to other people |
| Effort | One selection in, one text out | Choosing messages, quotes, languages, recipients, length |
| Promise today | None affected | Mail's README has to change first |
| Benefit | Good | Probably greater |

**Recommendation: Documents first.** It proves the whole way with the smallest risk. Mail comes next with a PRD of its own in Mail's repository.

The slice: one company connection, the shared window, and **Rewrite with AI** in Documents.

1. The member selects text and opens the command. The Shell opens the AI plugin's window with that text.
2. The member picks "Clearer", "Shorter" or types a wish, sees the destination, and sends.
3. The text appears in pieces. Stop, try again, or close.
4. **Replace** gives the text back to Documents. It is offered only for a complete answer. Any other can only be copied. In suggesting mode it becomes a suggestion. If somebody changed the passage in the meantime, Documents replaces nothing and offers to copy the text.

The first version replaces text within one paragraph. If formatting was removed, Documents says so afterwards, with the hint that Undo restores it.

**The window** is the AI plugin's page in a dialog of the Shell, as with the content picker. It needs one small addition to the mount context: the host hands over a text and gets a text or nothing back ([contract](../../contracts/text-assistant-v1.md)). So every application shows the same notice, and none of them builds it again. The Shell names the application that opened it. For the server of the AI plugin this name is a statement of the browser, not a proof, and Audit calls it that.

**If the AI plugin hangs,** its window ends, and the page of the application stays as it is. The Gateway names an application that only does not answer apart from one that was withdrawn (`waiting` in the [catalog](../../contracts/shell/v1.openapi.yaml)). After a withdrawal the Shell loads the page again, so that no withdrawn code stays in it.

**Limit of this design:** the window is no barrier against a hostile application that was admitted, for a company model as little as for [an own one](#members-own-models-ac-03). The same is true for passwords in Mail today. Calls by grant are different: there the platform proves which application calls.

## Hardware [AC-10]

The smallest host that is tested has 4 GiB. **It cannot run a useful model beside the suite.** Such an installation connects to another machine or to an outside service, or has no AI.

- FuzzyPeanut does not install a model server and does not download models. The administrator does both.
- A local model needs memory for the model file and for the text it works on, **in addition** to what the suite needs, and disk space for the file. The model server's documentation gives the figures for each model. Without a suitable graphics card, answers can be too slow to use.
- We recommend a separate machine, so that a busy model does not slow down everybody's applications.
- We publish figures only for the machines and models that we measured, with the result. The first slice includes one such measurement, and the memory of the AI plugin itself.

## What happens to 0060 [AC-11]

| 0060 | Now |
| --- | --- |
| AI-01 Core | **Here**, as a plugin instead of a profile (AC-01, AC-06) |
| AI-02 Registry and models | **Here**, reduced: providers by 0100, connections in the plugin (AC-02) |
| AI-03 Generic local adapter | **Here** (AC-02) |
| AI-04 Local integration | **Here**: Ollama and a second server (AC-02) |
| AI-05 External adapters | **Here**: one outside service through the same protocol. **Later**: services with a protocol of their own |
| AI-06 Levels and personal settings | **Here**: own models (AC-03). **Dropped**: classification labels and rules for each model and group |
| AI-07 Budgets and reports | **Here**: simple limits (AC-08). **Later**: accounting, prices, reports |
| AI-08 Shared window and SDK | **Here** (AC-04, AC-09) |
| AI-09 In the applications | **Here**: one feature in Documents. **Later**: Mail next, then Spreadsheets, Presentations, Calendar and Files, each with a PRD in its repository |
| AI-10 Search in own content | **Later**. It needs a search that respects each member's rights first. |
| AI-11 Tools | **Later**, through 0100 |
| AI-12 Assistant | **Later**, after AI-11 |
| AI-13 MCP | **Dropped** until somebody needs it. It would be a second way to the same tools. |
| AI-14 Pictures, speech and others | **Dropped** as a collection. An application that needs one brings a new interface. |

Notes and Wiki, Chat, Projects and Tasks, Photos and Media, and Forms and PDF **leave the plan**, because these applications do not exist. Each can bring its own AI feature when it does.

## Order

1. **First slice** (AC-09): contract, amendment of ADR 011, AI plugin with one company connection, inside or outside, limits, the checks during an answer, the mark for a restored backup, window, Documents. It needs the Registry part of 0100 and the dialog of 0101.
2. **Several company connections, and own models** with the list of services. It needs 0102 and the hold on a member's access. Free addresses come last.
3. **Work without a member**, with the first application that needs it. It needs the grants of 0100.

Each step can be released alone. Work on all three goes on at the same time where it can.

| Contract | Content |
| --- | --- |
| [fp.ai.text-generation 1.0.0](../../contracts/services/fp.ai.text-generation-1.0.0.openapi.json) | Answers in pieces for the window, jobs by grant, sizes, times and codes |
| [Text assistant](../../contracts/text-assistant-v1.md) | The window: a text in, a text out |

Both are drafts on the branch. The file of the interface can still change there, with its digest. From the merge on it is published and never changes.

## Acceptance

Tests use a small server that answers in a fixed way. In addition, each supported server is tested for real, and the record names version and model. Tests in CI need no paid account.

**Unsaved text in Documents.** `components/shell/tests/document-draft-browser.mjs` runs the built Shell with the real module of Documents, first with its commit `a9b3bf2fc678dd370832748fa4d485cd1b6bafba`. The required checks do not run it, because it needs a build of Documents. So it is a run of its own on the final commit, with the Documents commit that ships then: `run-connections.sh` with `FP_TEST_DOCUMENTS_DIST`. The Gateway and the service are simulated in it, and it does not cover a page whose script stands still. It shows one limit: if storing the draft takes longer than the second that the Shell waits before it loads the page again, the last edit before a withdrawal is lost. The edits before it stay.

| ID | Evidence |
| --- | --- |
| AC-01 | A signed AI plugin and a second one from another publisher: the administrator selects one, and Documents works with both unchanged. Plugin absent, disabled and stopped: no command or a clear message, and all other functions work. |
| AC-02 | Real runs with Ollama, a second server and one outside service. A private address that the operator did not list is refused by the plugin on Compose and Kubernetes, and separately by the network on Kubernetes. A listed name that suddenly leads to another address is refused. Another model, key or side pauses the grants. The key is in no answer, log, Audit record or export. |
| AC-03 | Off after installation. Each row of the table of events, with the time measured against 5 seconds and the database checked for the deleted key. No server operation returns the key, and none uses it for another member or for a grant. Hostile addresses: names that change their answer, mixed public and private answers, IPv6 forms, redirects, the installation itself under another name, endless and slow answers. A backup from a time when own models were on, with a key and a company connection that were deleted since, restored with both commands. A service that leaves the operator's list: back within 24 hours with the same and with another address, missing for longer, a restart of the plugin in between, a deliberate `off` for less and for more than 30 days, a list that is written again without the service after an `off` of five days, and a plugin that was away for days soon after it first saw the service missing, with a list that had not changed for longer than 24 hours before. With a missing or unreadable list the plugin does not start, and the keys are still there afterwards. The hold: each way to lose access, several changes between two questions, plugin away, member gone and back, a disabled and enabled account. Uninstalled with kept data and installed again, with own models switched on before: the old key is not used and is gone from the database, also after the administrator confirmed in the review that the earlier access returns. The same with Authorization stopped during the uninstallation. Both run with 0102 and this PRD joined, not with a stand-in for Authorization. |
| AC-04 | Browser: text and destination are visible before anything leaves, checked with a recording server. The chosen model stops: no request reaches any other one. The connection is withdrawn between showing and sending: nothing is sent. Keyboard and screen reader (WCAG 2.2 AA). |
| AC-05 | With no member signed in: a call with a grant works. Refused: no grant, another connection, a member's own model, another organization. Withdrawal and restart during a job, and an attempt to fetch it with another grant. A mail with hostile instructions gives one of the allowed labels or an error, and changes nothing. |
| AC-06 | Pieces through the real Gateway. After Stop, closing the page, sign-out, withdrawn access, and a connection, service or application that was withdrawn during the answer, the recording server sees its connection closed, with the time. Each time limit. A repeated job start leads to one request. |
| AC-07 | Documents with hostile instructions, HTML, links and picture addresses: nothing is run, loaded or changed without the click. Undo restores the text. Database, logs and Audit are searched for the text of a request. |
| AC-08 | Many requests at once at the last free place, for member, grant and organization. A grant at its limit leaves members their part, and so do many grants together, except where the limit is 1. Odd limits, a limit of 1 and a limit of 0. A request with an own model counts as a request and uses no tokens of the organization. A service that reports nothing, or a wrong number. A restart in the middle. |
| AC-09 | A member rewrites text in a signed installation, alone and while a second member edits the same passage, also in suggesting mode |
| AC-10 | The record of one measured machine and model. The suite with the AI plugin and a model on another machine, on the 4 GiB host. |
| AC-11 | 0060 and the index point here |

## Out of scope

Installing or training models, weights in our images, tools, an assistant, MCP, search in the organization's content, pictures and speech, changes without a member's confirmation, billing, a model that runs in the member's browser or on their laptop, and an agent program on members' computers.

## Questions for the owner

Provisional since 2026-12-30: the owner ordered the work without answering these, so the recommended answers apply until the owner says otherwise.

| No. | Question | Recommended answer |
| --- | --- | --- |
| 1 | May members with an own model enter any public address, or only choose services that the administrator listed? | Only listed services at first. Free addresses later, as a second switch that is off. |
| 2 | Which feature comes first? | Rewrite in Documents, then Mail |
| 3 | May the company model be an outside service, or only a server of the organization? | Both. The administrator decides, and members always see which it is. Without outside services, small installations have no AI. |
| 4 | Does this PRD replace the plan in 0060, and may ADR 011 be changed to match? | Yes |
| 5 | 0054 ends a selection with every update of the provider. Should the AI plugin stay selected after its updates? | Yes, for the same publisher and the same major version. Otherwise AI would be gone for everybody after each update until an administrator selects it again. |
