# PRD 0100 — Plugins provide to other plugins, through one registry

Status: **In progress since 2026-12-30** (owner: "implement plugins working together"), on the branch `feature/0100-application-services`. Nothing of it is merged before 1.0.0 is released. The [questions](#questions-for-the-owner) are answered provisionally with the recommended answers. The [contracts](#contracts) come first.

**Direction from the owner, 2026-12-29:**

> actually, I think there should be a shared registery in the backend, allowing all plugins to provide to other plugins. Like something could provide a mail handler for support@ (support tracker) or sales@ (crm), etc. Calendar provides scheduling... etc

> what if I want to insert a spreadsheet in my document or email? Spreadsheet plugin should `PROVIDE` Spreadsheet widgets to other plugins that can consume them like Documents or Mail?

> plugins should also `PROVIDE` permissions, you shouldn't have "Can Send Mail" as a perm unless you've the mail plugin installed

> I could see this as an inter-plugin "singleton" along with identity... it will probably change the plugin cookiecutters as well

## The idea

A plugin declares in its signed manifest what it provides and what it uses. One registry in the platform knows the offers. There are four kinds:

| Kind | Example | Where |
| --- | --- | --- |
| Service, one selected provider | Scheduling mail, address book lookup | Exists today as a capability. Calls without a member are new. |
| Service, many providers side by side | Mail handlers: a support tracker for support@, a CRM for sales@ | New, this PRD. First use: [0099](0099-mail-plugin-routing.md) |
| Widget: content of one application shown inside another | A sheet in a document | The list of providers is this PRD. The content is [0101](0101-insert-content.md). |
| Permission | "Send mail" exists only with Mail | Defined in the manifest today, but not followed everywhere: [0102](0102-plugin-permissions.md) |

Permissions have their own PRD, because it repairs what exists, needs nothing from here, and can partly come before 1.0.0.

## What exists

The **Registry** already is the shared registry of signed offers. A package declares `capabilities.provided` and `capabilities.consumed`. The Registry checks namespace, route, contract and version, and binds one provider for each organization. An administrator can select another one ([0054](../Done/0054-capability-provider-administration.md)). This PRD extends it and builds no second one.

| Missing | Today |
| --- | --- |
| Several providers | "One provider binding per consumed capability" ([manifest contract](../../contracts/plugin-manifest.md)). Two matching offers are `CAPABILITY_AMBIGUOUS`. |
| A common interface with several implementations | A capability ID is at the same time the interface and its owner. Documents, Spreadsheets and Presentations share one [contract](../../contracts/capabilities/office-resources.openapi.json) under three IDs, and Mail and Files name all three. A fourth provider needs a new release of both. |
| Calls from one application's server to another | Calls go through a member's browser and session. The Gateway accepts a session or a connected device, not a workload. A workload has no network path to another one. |
| Work without a member | No grant has an application as its holder. [0098](../Done/0098-background-access.md) answers only which **members** may use the caller's own route. |
| One view for the administrator | The Capability providers page shows the providers, not who uses whom. |

## One singleton, and where it lives

**Recommendation: no fifth service.** The singleton is the platform core that exists, with one owner for each question. It looks like one thing from outside.

| Question | Owner |
| --- | --- |
| What is offered, by which release, and which provider is selected? | Registry |
| Who may use it: member, group or application? | Authorization |
| Who is calling? | Identity |
| The call itself | Gateway |
| What happened | Audit |

- **A plugin author sees one surface** in the SDK: `provide`, `find`, `call`, and the grant behind them.
- **An administrator sees one page**, "Connections between applications": who provides what to whom, for which destination, since when, and the last failure.

Compared with a separate broker service:

| | Extend the core (recommended) | Separate broker |
| --- | --- | --- |
| Queue and retry | Stays in the calling application, in its own database. Mail has this for sending. | Better: one queue for all |
| Load and failures | Shares the Gateway. Needs its own slots and time limits. | Better separated from the members' traffic |
| State | One source for each question | Copies offers and grants, or asks the Registry and Authorization anyway |
| What it sees | The Gateway already carries this kind of data and stores none of it | A new trusted part that **stores** other applications' data, with keys, retention and backup |
| When it fails | Nothing new fails | One more part that every connection needs |
| Cost | Code in existing services | Another service, its database and probably a message broker. The installer runs neither RabbitMQ nor Redis today, and 4 GiB is the smallest qualified host. |

**Reconsider when** one of these is measured or decided: at least three applications have built the same queue; one event must reach many applications; or service calls slow down members although they have their own slots. Then decide on a shared **delivery** service. The offers and grants would still stay where they are.

### When a part is down

The Gateway asks the Registry, Identity and Authorization for every request, and keeps no old answer. That stays, because a kept answer would break the 5-second limit for withdrawal.

| Down or restarting | Effect |
| --- | --- |
| Registry, Identity or Authorization | As today: no application request gets through until it is back. Running workloads go on with work that needs nobody else. A service call fails with "try again" and is never counted as refused. |
| Gateway | As above, and no page loads |
| Provider | Only calls to it fail. The caller keeps its work and shows it as waiting. |
| Audit | Follows the present rule of the operation that is recorded |

So the caller must keep its work durably, and nothing may assume that a call succeeds at start. A plugin must start and stay healthy when no provider answers.

**Several replicas.** Compose and Helm run one replica of each platform service today. The design must not depend on that: offers, selections and grants live in PostgreSQL, and a change is one transaction with a revision. Slots live in the memory of one Gateway process, so with several replicas the limit is for each replica. That must be documented or changed before several are supported. Losing a replica loses no work, since the caller repeats with the same operation ID.

## Design

Names are *proposed* and settled in the contracts.

### Interfaces [AS-01]

An **interface** is a published contract with an owner, a version and conformance tests, for example `fp.mail.receiver` 1.0.0. The platform owns the names below `fp.`, as it already reserves `fp.ai.*` ([AI contract](../../contracts/ai/v1.md)).

- A provider keeps a capability ID in its own namespace and adds the interface that it implements.
- A consumer names the interface, and says whether it uses **one** selected provider or **many**.
- Compatible changes raise the minor version. A breaking change is a new major version, offered beside the old one.
- The Registry checks the declaration. The conformance tests check behavior. They run in the provider's own build, and the platform never claims that a declaration alone proves behavior.
- Later, a plugin may define an interface in **its own** namespace, so that third parties can serve each other without a platform release. It declares nothing about `fp.` ([question 1](#questions-for-the-owner)).

```json
"provided": [{"id": "org.example.tracker.mail-receiver", "version": "1.0.0", "route": "mail",
              "interface": "fp.mail.receiver", "contract": {"path": "/mail-receiver.openapi.json", "digest": "sha256:..."}}],
"consumed": [{"id": "fp.mail.receiver", "range": ">=1.0.0 <2.0.0", "providers": "many", "optional": true,
              "contract": {"path": "/mail-receiver.openapi.json", "digest": "sha256:..."}}]
```

A capability without the new fields works as today, with one provider. No existing package has to change.

### Finding providers [AS-02]

A new version of the [Registry handoff](../../contracts/registry/handoff-v1.md) lists all active, approved and compatible providers of an interface in one organization. The Gateway offers this list in two forms:

- to an application's **server**, only for interfaces in its manifest;
- to a **member's browser**, only with providers that this member may use, as contextual actions do today.

An entry has the plugin ID, its name and the interface version. The **destinations** (a queue, a pipeline) come from the provider itself, through an operation of the interface. The Registry does not store them. A destination has a stable ID, a label and its availability.

### Calls between servers [AS-03]

The caller's workload calls a private Gateway endpoint with its workload proof. The Gateway resolves the provider for each call and forwards it on the provider's declared route. There is no direct network path, and no address comes from a user.

| Form | Authority |
| --- | --- |
| **For a member** | The member's own delegation plus the proof of the calling workload, valid for seconds and bound to the request. The call can do what that member can do in the provider, never more. [Recipient discovery](../../contracts/recipient-discovery/v1.md) uses this double proof already. |
| **Without a member** | A grant that an administrator gave to one using application, for one provider, one interface, one destination and one direction. It belongs to the organization and records who gave it. |

The provider sees which application is calling, for which organization, and either the member or the grant. It checks this itself before it reads or writes. The caller can not name its organization or its own ID; both come from the admission of its key. This needs changes in [Identity v1](../../contracts/identity/v1.md), [Authorization v1](../../contracts/authorization/v1.openapi.json), the Gateway, and the network rules of the deployment controller for Kubernetes and Compose.

### Grants and changes [AS-04]

Installation shows what a package provides and uses. **Installing it grants no call.** The administrator creates a grant where it is needed, for example when activating a mail route.

| Event | Effect |
| --- | --- |
| Grant withdrawn | New calls stop within 5 seconds, and running ones end then too ([security baseline](../../docs/security.md#background-work-for-a-member)) |
| Provider or user disabled | Calls stop within 5 seconds. The grant stays and works again when it is enabled. |
| Upgrade or rollback, same major version | The grant stays |
| Upgrade or rollback without a compatible interface | The grant is paused, with the reason. The review of the upgrade says so before. |
| Another provider selected | For **one** provider, the binding moves as today. A grant never moves by itself to another plugin. |
| Uninstalled, purged, installed again | As for permissions in [0102](0102-plugin-permissions.md#life-of-a-permission-pp-03) |

### Limits, loops, isolation and records [AS-05]

- **Slots.** Service calls have their own slots in the Gateway: for each calling application, for each provider and for the organization, apart from those of members. A slow provider fills only its own.
- **Size and time.** 4 MiB for a request, as for other API calls, and a fixed time limit. Larger content is read in parts by reference.
- **Cycles.** Two applications may use each other: Mail calls a tracker, and the tracker sends through Mail. The manifest contract leaves out an optional binding that would close a cycle. A **many** use and a use by grant are therefore not edges of the dependency graph and must not be required for start. Required dependencies stay free of cycles.
- **Loops** at run time: a call carries its depth, and the Gateway refuses more than three. An interface with stored work needs its own loop rule, as 0099 has for mail.
- **Organizations.** Offers, selections, grants and calls belong to one organization. An identical plugin in another organization is never listed or called.
- **Audit** records grants, changes, tests and refusals with IDs and codes, never content or destination labels. Ordinary calls are counted, not recorded one by one.

**Delivery stays with the caller.** Retry, order and storage depend on the work, and the caller already has a database and a backup. The SDK gives an operation ID and error classes: try again, refused, unknown. Each interface says which operations may be repeated.

## Compared with what exists

| Mechanism | What it does | With this PRD |
| --- | --- | --- |
| Capabilities and selection (0054, [ADR 009](../../docs/infrastructure-providers.md)) | One provider for each capability and organization | Stays: the **one** form. Package and selection keep working. |
| `implements` in `providerDeclarations` | An infrastructure provider takes over another package's capability | Stays |
| DAV lookup by local name ([DAV 1.1](../../contracts/capabilities/dav-v1.md)) | The Gateway finds `<plugin>.carddav` and refuses several | Stays. Local names stay special to DAV; new interfaces have an explicit ID. |
| [Contextual actions](../../contracts/contextual-actions-v1.md) (0042) | Many plugins add a menu action to a host. In the browser, text values only, opens the provider's page. | Stays. It opens, it does not call or show content. |
| [Recipient discovery](../../contracts/recipient-discovery/v1.md) | A platform service with its own admission | Stays. It is the model for a call on behalf of a member. |
| Declared events | Fields in the manifest. No component publishes or consumes one. | Stay unused. One event for many applications is a later question. |
| [0098](../Done/0098-background-access.md) | Which members may use my own route now | Stays, and is needed for work that belongs to a member |
| Mail scheduling for Calendar | Calendar sends through Mail from the member's browser | Stays. It acts on a member's deliberate action. |
| Contacts lookup for Mail and Calendar | One address book, in the browser | Stays |
| Files storage and pickers; Office resources for Mail and Files | Fixed list of three editors, bytes through the browser | Can move later to one interface with **many** providers. The old IDs stay for as long as the major version is supported. |

[0053](0053-ecosystem-follow-ons.md) and [0059](0059-provider-roadmap.md) do not overlap: 0053 is about tools and installation, 0059 about choosing **one** infrastructure provider. [0096](0096-developer-cli.md) is touched, see below.

## Plugin templates [AS-06]

The Python, TypeScript and Rust templates have the same structure. Today they ask for `kind`: `application` or `provider`, and a provider gets no pages.

| Part | Change |
| --- | --- |
| Question `kind` | Stays, with the same default |
| New question `example` | `none` (default), `provides-service`, `uses-service`, `provides-content`. One value, so that the number of combinations to test stays small. `provides-content` comes with 0101. |
| `plugin.json` | The parts for the chosen example only. With `none` the output is what it is today, except for the guides. |
| Example code | Provided: `fp.mail.receiver` 1.0.0 with two destinations, usable beside a second provider. Used: find, let the administrator choose, call, and behave well with no provider. |
| Permissions | The present `<plugin>.use` with its description stays the example. No extra question. |
| Tests | The interface's conformance tests run in `tests/run.sh` when an interface is declared |
| Local platform | `tests/fixtures/authorization.py` stands in only for Authorization. It gets the provider list and the call endpoint, and refuses wrong questions as it does now. `tests/compat.sh` still checks against the real platform. |
| Skills | `capabilities`: one or many, interface, grant, server calls. It says today that only the member's session carries calls. `add-permission`: name, renaming and removal (0102). It also says that a route below another one overlaps, which the manifest contract now allows. `frontend-view`: content for others (0101). `admission-review`: new checks. |
| `fp` ([0096](0096-developer-cli.md)) | It refuses templates with hooks that it does not know. Its release must come before the new templates. |

**A plugin made from today's template** keeps working unchanged. To move, it raises the SDK (skill `update-platform-sdk`), copies the new schema and fixture, and adds the interface fields. The guide shows this as one change. There is no automatic conversion.

## Contracts

The names in the design above were proposals. These texts are normative:

| Text | Content |
| --- | --- |
| [Calls between applications](../../contracts/services/v1.md) and its [OpenAPI file](../../contracts/services/v1.openapi.json) | Interfaces, destinations, grants, the private endpoint, proof, errors, limits, loops, records |
| [fp.mail.receiver 1.0.0](../../contracts/services/fp.mail.receiver-1.0.0.openapi.json) | The first interface, for 0099 |
| [Manifest](../../contracts/plugin-manifest.md#interfaces-and-calls-between-applications) | `interface`, `providers`, `returnRoute` |
| [Registry handoff 1.17](../../contracts/registry/handoff-v1.md) | Consumer and providers of an interface |
| [Identity](../../contracts/identity/v1.md#delegation-on-behalf-of-a-member) | A member's authority for a second route |

What they settle beyond the design:

- **Who is calling** comes from Authorization, not Identity. Since 0098 the admission of a workload's key there names its plugin and organization. Identity knows only the key. This needs no new signing key and no second enrollment.
- **The provider verifies a one-time token** at Authorization, as it does with a member's delegation. The platform signs no new kind of proof.
- **One grant names its directions.** The administrator approves once, and the way back is stated explicitly. A separate grant is needed to use another capability, such as sending.
- **A withdrawal is final.** Work that waits for a grant to return waits for an application to be enabled, restored or updated, not for a new grant.
- **A grant is requested in the application and confirmed in the Administrative Shell**, both with a platform permission of its own (`platform.connections.manage`). The application's page shares the administrator's session with every module on it, so it cannot prove their decision. This is a second step that the design did not have.
- **Only operations that the contract marks can be called.** The declared interface limits what a consumer reaches.
- **A grant belongs to one installation of each side**, counted by the Registry. An application that is installed again gets its connections back only by the administrator's choice, also when the event arrives late.
- Sending through Mail is Mail's own capability with its own contract. Its destination is the approved sender.

## Implementation record

| Step | Evidence | Open |
| --- | --- | --- |
| AS-01, Registry and `fp plugin validate` (2026-12-30): manifest checks, migration 0050, `services/resolve`, `catalog service-providers` | Unit tests of Registry and CLI. Registry conformance against PostgreSQL with signed packages: two providers for a `many` use, a `one` use without a selection, another organization, a provider before and after activation, a withdrawn approval, installation numbers. | Selecting a provider for an interface in the Administrative Shell came with [0103](0103-ai-capability.md) (migration 0058). `FP_TEST_PROVIDER_SWITCH=1` of `components/shell/tests/run-browser.sh` tests it live. |
| AS-02, Authorization (2026-12-30): migration 0020, grants, single-use proofs, call tokens, limits, the depth of a chain, records for Audit | The whole Authorization suite against PostgreSQL (`components/authorization/tests/run.sh`), with `service_calls.py`: confirmation only by the administrative Gateway, repeated proof and token, withdrawal during a call, set aside, restore and purge with a held event, limits, a withdrawn key, a failing database. | The upgrade test with an image of the previous release. |
| AS-05, records in Audit (2026-12-30): migration 0021, delivery from Authorization with a writer key of its own, `consumer`, `provider` and `code` in a record, the end of old records, the two applications and the code in the page "Audit" | Unit tests of Authorization and Audit. The writer key in a new installation and in one from before, for Compose and Kubernetes (`tools/installer/test-settings-policy.sh`). At f9af7ca7 the whole suites of Authorization and Audit against PostgreSQL: delivery after an absence of Audit, a refused record that does not hold up the others, the names for the administrator, the end of old records. In the live test of the Gateway row the real Audit had all 32 records, also those from the time when it was away. | An installation that is updated, and the way back. |
| AS-02, Identity (2026-12-30): migration 0030, delegation on behalf of a member | The whole Identity suite against PostgreSQL (`components/identity/tests/run.sh`): three applications in a row and a fourth, foreign and changed delegations, a platform route, a signed-out session. | The upgrade test with an image of the previous release. |
| AS-03, Python SDK (2026-12-30) | Unit tests with the vectors of the contract, and the transport against a TLS server that ends connections in different ways. All calls of the next row use it. | Nothing known. |
| AS-02 and AS-04, Gateway (2026-12-30): private call endpoint, limits and memory budget, end of a running call | Unit tests with stand-ins. Live with the real Registry, Identity, Authorization and Gateway, PostgreSQL and TLS (`FP_TEST_CATALOG_ONLY=1 FP_TEST_SERVICES=1` with `components/gateway/tests/run-tls.sh`): four signed applications, a delivery with a call back, a chain that ends at the fourth call, unmarked operations, other applications, a missing proof, a member with and without the right at the provider. A running call ended 1.0 s after its grant was withdrawn and 1.0 s after its provider was disabled. Registry, Authorization, Gateway and Identity were each ended without a warning and started again: a running call ended at most 4.5 s after the loss of the Registry or Authorization, a new one got `PLATFORM_UNAVAILABLE` and never reached the provider, and the same grant worked after the return (f9af7ca7, with the Python and the Rust SDK). After the merge of main at 858dd51f the same test passes again with both SDKs, and also with an interface that a provider offers below its own root: a call by grant and a request from a page, to each of the two (c839646d). With 8 calls of 4 MiB in each direction and 16 open uploads of 4 MiB the Gateway used at most 107 MiB. | The activation of the applications is a fixture there. A call on Kubernetes. |
| AS-03, Rust SDK (2026-12-30) | Unit tests with the vectors of the contract, and the HTTPS fixture of the SDKs (`contracts/conformance/run-sdk-https.sh`): short, too large and redirected answers, no connection, wrong arguments, states, verification of a member and a grant. | The live test of the Gateway row passes with it (0f9ee08f). An earlier run on an overloaded machine ended at the call after a withdrawal with another error than expected. The error was not recorded and did not come back, so its cause is unknown. |
| AS-05, routes for people (2026-12-30): request, list, withdraw and the providers for a member at the Gateway of the applications; list with names and labels, confirm and withdraw at the administrative Gateway; `platform.connections.manage` for the first administrator | Unit tests with stand-ins for the services and the provider (`browser/connections/tests.rs`): the member's own access to the destination, an absent, unavailable, foreign or deceiving destination, a missing permission asks nobody, only the administrative Gateway confirms, origin and session on both, withdrawal without Registry and provider, a silent provider does not stop the list. A provider that is asked about a destination gets a delegation that it cannot use for a further call. With the real services, through both Gateways: a grant from the request to the withdrawal, a member without the permission, one without access to the destination, and the refused further call with the delegation of either Gateway. Identity's database suite passes with that delegation. | Nothing known. |
| AS-03, TypeScript SDK (2026-12-30): `@fuzzypeanut/sdk/services` for a backend, because the TypeScript template has one; grants for pages | Unit tests with the vectors of the contract. In Bun 1.4.5, also compiled to one executable, against a TLS server: a call, a redirect, a too large answer, another certificate authority, no connection. | The live test of the Gateway row with it. |
| AS-05, Shell (2026-12-30): `context.services` for modules, the page "Connections between applications" | Unit tests: a module cannot choose the address or the organization, only offered operations are sent, the list of providers is at most 5 seconds old, the limit of an answer can only be lowered, requests end with the mount. Type check and build of the Shell. In Chromium and Firefox with a stand-in for the Gateway (`components/shell/tests/run-connections.sh`): the page in light, dark and at 320 pixels with axe, the focus after each change, two applications with one name, a lost answer, a conflict, a missing permission, and a module that calls a provider. | The page and a module with the real services in one run. A screen reader and WebKit. |
| Conformance kit for `fp.mail.receiver` (2026-12-30): [contracts/services/conformance](../../contracts/services/conformance/README.md) for the receiver and for both parts of a mail application | `selftest.py`: an application in memory that keeps the contract passes, and 25 faults of a receiver and 18 of a mail application are found. | `fp.content.provider` has no kit. The authors of the Python template, its test receiver and Mail report complete runs with their applications (2026-12-30). |
| AS-02, network rules (2026-12-30): `workloadServices` in the Registry's snapshot, the controller's network and setting, the Gateway's own certificate, key and trust in new and existing installations | Unit tests of Registry, controller and Gateway: only a workload that takes part gets the fourth egress rule (Kubernetes) or the second network (Compose), and a container with another set of networks is refused. `tools/installer/test-settings-policy.sh` for Compose and Helm: first installation, upgrade, interrupted run, withdrawn permission, renewal. The Compose files and the Helm chart render with the listener on its own network or Service. On K3s with the changed admission policy (`components/deployment-controller/tests/live_services.sh` in the enrollment test, f9af7ca7): a workload that takes part reaches port 8445 and no other port there, one that does not take part has no way, and a pod outside the workloads loses its way with the rule of the chart. After the merge of main at 858dd51f the same test passes on Compose and on K3s, each with both kinds of workload (c839646d). | An update from the previous release and back. The Registry's database conformance with the new field. |

Tests that the security review of the contracts asks for:

- Request, uninstall, install with restore: the request is not valid.
- Install, grant, purge, install, with the event held back: the old grant is not valid, and the late event does not touch a new one.
- Full load of these calls together with the upload slots within the Gateway's memory.
- A repeated proof, a withdrawal during a call, a parent that was never verified, and a loop without a parent.

## Order

1. **Contracts and SDK**: manifest fields, handoff, Identity, Authorization, Gateway, conformance kit. Rust and Python have the server side, TypeScript the browser side.
2. **Proof with one real pair**: Mail (0099) and a receiver from the Python template, because it is the shortest to read. Change the contracts here if they do not fit.
3. **The other two templates**, then the guides.
4. **Later, each decided on its own**: interfaces defined by plugins, and the Office resources as **many** providers.

## Acceptance

| ID | Evidence |
| --- | --- |
| AS-01 | Old packages, unchanged, are admitted and bound as before. A new package is refused by an older platform with a clear code. Wrong namespace, contract and version are refused. |
| AS-02 | Two signed providers of one interface in one organization are both listed, a third appears without a change of the consumer, and none of another organization does |
| AS-03 | A call for a member and a call by grant on Compose and Kubernetes. Refused: no grant, wrong destination or direction, replay, another organization, a forged caller, a direct connection |
| AS-04 | Each row of the table of changes, with the time measured against 5 seconds, and with each platform service stopped and started again |
| AS-05 | A hanging provider delays neither another provider nor a member. Two applications that use each other install, start and stop. A loop ends. No content in Audit or logs. |
| AS-06 | `none` gives the same manifest as before. Each example passes its tests, and a plugin from the old template still installs. |

Out of scope: a message broker, shared retries, events for many applications, calls between installations, provider addresses given by a user, and choosing a provider automatically when one fails.

## When 0100 and 0102 are joined

Two migrations of Authorization join them. They need both PRDs, so they come with the joint pull request.

| Migration | What it does |
| --- | --- |
| 0033 | An uninstallation sets the grants of the application aside, and a purge deletes them, in the transaction that records the event of the Registry. The administrator's one answer at the next installation returns or deletes them together with the access of people. The rules are in the [contract](../../contracts/services/v1.md#uninstall-restore-and-purge). |
| 0034 | Audit also receives what the installer carried over (0102, migration 0029), by the delivery of 0021. A row of `policy_operator_journal` without an `event_id` is not delivered. The pairs of permissions stay in Authorization. `service_records_prune` never deletes from that table: it is the operators' record. |

Tests: `permission_lifecycle.py`, `service_calls.py` and `carry_permissions.py` in `components/authorization/tests`, and `components/shell/tests/source-install.mjs`. Open on the branch with only these two PRDs: the whole suites, the live test with the real Audit, and Compose and Kubernetes.

## Before 1.0.0

**Done, checked on 2026-12-30.** Point 1 is on the main branch of Presentations: unknown objects are kept, and a file of a later version is refused (`src/model/serialize.ts`). Points 2 and 3 are in the [manifest contract](../../contracts/plugin-manifest.md#fields-added-later). The platform range stays unchecked, and the contract says so.

**Nothing has to be reserved in the manifest, in the mount contract or among local names.** The schema allows no unknown field, so an older Registry refuses a package with new fields and never misreads it. New optional fields were added this way before (`context`, `navigation`): the platform first, then the packages. The mount context can get optional functions without breaking a module. Interfaces have their own IDs, so a local name like `mail-receiver` needs no reservation.

| | Point | Size |
| --- | --- | --- |
| 1 | **Presentations drops elements that it does not know.** `normElement` in `src/model/serialize.ts` removes an unknown element without a word, also when a deck is loaded. The next change that adds or removes an element on that slide, or changes the slide itself, stores the slide without it. The version in a `.fpslides` file is not checked. A 1.0 application would lose content of a later one after a rollback, from a tab left open during an upgrade, or from a file. Keep the element and show a placeholder, or at least refuse to open. | Small, Presentations only |
| 2 | Write the rule for additions into the manifest contract: new optional fields may appear within schema 1.0.0, the platform must know them first, and the `sdks` range is the check. Say "one provider **for this kind of use**" in the manifest contract and the developer guide, and that names below `fp.` belong to the platform. | Text |
| 3 | The `platform` range in every manifest is not checked. The contract names `PLATFORM_INCOMPATIBLE`, but no code returns it. The `sdks` range is checked and is enough as the gate. Check the platform range too, or say that it is not checked. | Small to medium, or text |

Documents and Spreadsheets need nothing. Documents refuses an unknown part, and Spreadsheets refuses or keeps it. Neither drops it. Mail needs nothing either, because a message only ever gets a static copy (0101). A later file format must raise its version number, so that 1.0 can refuse it clearly. The small repairs of the permission pages are in [0102](0102-plugin-permissions.md#before-100).

## Questions for the owner

Provisional since 2026-12-30: the owner ordered the work without answering these one by one, so the recommended answers apply until the owner says otherwise.

| No. | Question | Recommended answer |
| --- | --- | --- |
| 1 | Who may define an interface? | At first only the platform. Plugins in their own namespace as a later step, when the first pair works. |
| 2 | May an application call another one when no member is involved? | Yes, only through the Gateway and only with an administrator's grant for one provider, destination and direction. |
| 3 | When? | After 1.0.0, except the three points above, with point 1 as the important one. |
