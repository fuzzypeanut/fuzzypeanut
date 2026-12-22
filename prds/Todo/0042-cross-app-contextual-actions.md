# PRD — Cross-app contextual actions

Status: **Approved 2026-12-17 ([decision register](../../docs/decisions.md#identity-contextual-actions-component-repositories-and-mail-hosting-owner-directed-2026-12-17)). Implemented and verified: CA-1 to CA-11 are met (see [Implementation and evidence](#implementation-and-evidence)); installer run [50939824877](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/50939824877) closed CA-11 (PR #136).** It closes divergence D-6 of the [architecture gap analysis](../../docs/architecture-gap-analysis.md).

## Decision

The owner's words (2026-12-12): "if we DON'T have calendar, then 'create a meeting' shouldn't exist as an option.. then later on if you install the Calendar later all users instantly get this new functionality."

The [decision register](../../docs/decisions.md#product-architecture-directive-answers-owner-directed-2026-12-12) records it: an action that one application contributes to another appears only when the contributing application is installed, and only to users entitled to it. It appears as soon as the application is installed, with no rebuild, redeploy or restart of the host application. It disappears when the application is uninstalled or access is withdrawn.

## Problem

Most of the parts already exist, but no one uses them:

- The manifest schema has `registrations.extensionPoints` (ID, version, contract artifact) and `registrations.contributions` (ID, point, version, handler, label, order, permission). The schema is in `contracts/plugin-manifest.schema.json`. The Registry checks that contribution IDs are unique and that extension points sit in the owner's namespace (`components/registry/src/manifest.rs`). No first-party package declares either.
- `GET /api/v1/registry/contributions` (`contracts/shell/v1.openapi.yaml`, operation `listApplications`) returns only the authorized application catalog. The Gateway builds it per user (`components/gateway/src/browser.rs`, `authorized_catalog`), and the Shell polls it every 2 s (`components/shell/src/App.svelte`, `refreshInterval`).
- Optional features already appear and disappear live. The Shell pushes optional capability bindings to a mounted module through `subscribeOptionalCapabilities`. PRD 0004 measured withdrawal within five seconds while the consumer stayed mounted ([0004](../Done/0004-shell-design-sdks.md), [optional capability rebinding](../Done/optional-capability-rebinding.md)).
- That mechanism only works for features the consumer wrote itself, such as Mail's Attach from Files. Contacts cannot show a Create meeting action that Calendar provides, unless Contacts takes a dependency on Calendar and ships Calendar-specific code. The owner's model forbids that.

## Goal

A provider application declares an action for an extension point that a host application owns. The Shell shows the action inside the host to every user who may use the provider, within five seconds of installation. It removes the action within five seconds of withdrawal. Neither the host nor the Shell is rebuilt, redeployed or restarted. Two actions ship first: Contacts → Create meeting (Calendar) and Contacts → Compose email (Mail).

## Design

### Declaration

The host declares the extension point it owns. Example for Contacts:

```json
"extensionPoints": [{
  "id": "org.fuzzypeanut.contacts.contact-actions", "version": "1.0.0",
  "contract": {"path": "/contact-actions.schema.json", "digest": "sha256:…"}
}]
```

The point's contract is a JSON Schema artifact signed with the host package. Contextual actions version 1 limits it to a flat object of string properties. Each property declares `maxLength` (at most 1024) and may declare `format` `uuid` or `email`. There are at most 16 properties and no remote references. The Contacts point declares `id`, `email` and `displayName`.

The provider declares one contribution per action. Example for Calendar:

```json
"contributions": [{
  "id": "create-meeting", "point": "org.fuzzypeanut.contacts.contact-actions", "version": "1.0.0",
  "handler": "create-meeting", "label": "Create meeting", "order": 100,
  "permission": "org.fuzzypeanut.calendar.personal", "context": ["email", "displayName"]
}]
```

- `context` is the one schema addition. It is optional, with at most 16 property names, and it names the only fields the provider receives. It is added to manifest 1.0.0 the same way [navigation 1.0.0](../../contracts/application-navigation-v1.md) was added. An installation must support it before it admits a package that uses it. A contribution without `context` receives no values.
- `permission` must be the permission of one of the provider's own routes. The Registry already resolves permission references (`REFERENCE_UNKNOWN`, [manifest contract](../../contracts/plugin-manifest.md)).
- `handler` is a key that only the provider's frontend interprets. It is never a path or a URL.
- The contribution creates no dependency or capability edge. Installing Calendar adds no Contacts → Calendar edge, and installing Contacts adds no Calendar → Contacts edge, so no cycle is possible (gap analysis D-2).
- First-party IDs use `org.fuzzypeanut` ([PRD 0040](0040-official-container-distribution.md) D-E). Packages built before that change use `org.example`.

### Serving contributions

- **Registry.** The internal applications catalog (`/internal/v1/registry/applications`) gains an `actions` list for the organization. It includes each contribution of an approved, active provider whose point is declared by an approved, active host with a compatible version (same major, host minor at least the contribution's). Its `context` names must be properties of the host's point contract. Anything else is left out, and the existing operator diagnostic `fp-registry catalog optional-capabilities` reports why (`incompatible`, `unknown-point`, `unknown-field`). The point contract is checked once, when the host package is admitted.
- **Gateway.** Per request and per user, the Gateway keeps an action only if three things hold. The host is in the user's authorized catalog. The provider is in it and launchable. The user passes authorization of the provider route that carries the contribution's `permission`. These checks reuse the route authorization that `authorized_catalog` already runs. They share the 650 ms bound used for optional capabilities. A failed or slow check drops the action, never the catalog.
- **Browser contract.** `GET /api/v1/registry/contributions` gains an additive top-level `actions` array, a minor change under ADR 007. Each item has `id` (`<providerPluginId>/<contributionId>`), `host`, `point`, `pointVersion`, `provider`, `label`, `order`, `handler` and `context`. The response also carries each served point's field constraints. `Cache-Control: no-store` is unchanged.

### Rendering and dispatch in the Shell

- The mount context gains one additive hook: `actions?.mount(element, {point, values})`. It returns an unmount function. The Shell renders a standard design-system action menu into the host's element, ordered by `order` and then by action ID. Labels are text nodes. The Shell renders nothing when no action applies. The hook serves only points that the mounted host itself declares. `values` is a callback that the Shell calls at the moment of the click.
- The Shell updates the rendered menu from each catalog refresh, which runs every 2 s today. It unmounts the menu with the host module.
- **Dispatch.** On a click the Shell looks the action up in the latest catalog snapshot. If the action is gone, it shows "This action is no longer available" and stays in the host. Otherwise it keeps only the contribution's declared `context` fields and checks each value against the point's constraints. Any invalid value refuses the whole action. The Shell then navigates to the provider's own workspace route (`/apps/{organization}/{provider}/`). It mounts the provider with a one-shot `action: {handler, values}` in the mount context. The values stay in memory. They never appear in the address bar, history or logs, and a reload drops them.
- **Provider.** The provider treats the values as untrusted input, the same as typed input. A handler only pre-fills the provider's own UI. Nothing is created, sent or saved until the user confirms. Calendar opens its new-event composer with the contact as attendee. Mail opens its composer with the contact in To.

### Live appearance and withdrawal

There is no new state and no push channel. Appearance and withdrawal follow the catalog that the Gateway rebuilds on every Shell refresh:

- **Install.** The provider's activation through the Shell (PRD 0031) or `suite.sh` makes its contribution eligible. The next refresh shows it in every open host.
- **Uninstall, disable or withdrawal of a user's entitlement.** The next refresh removes it. The host stays mounted and usable. A provider that is already open from a dispatch follows the existing application withdrawal.
- **Upgrade.** A provider upgrade that changes a contribution takes effect at activation like any other manifest change.

### Security

- **Routing goes through the Gateway, under normal authorization.** The provider's module assets (`/api/v1/ui/...`) and every API call it then makes go through the Gateway with the member's own session, and are authorized per request. Discovery never grants anything (docs/contracts.md).
- **No arbitrary destination.** A host can't name a destination, URL, plugin or path. It supplies values for its own point. The Shell resolves the destination only from the Gateway-served action, and the destination is always the provider's own workspace route. A provider can only contribute under its signed plugin ID. A host sees only actions for points in its own namespace.
- **Minimal context.** The provider receives only the declared fields of the host's signed point contract, within its bounds.
- **No injected code.** The provider runs no code inside the host. The Shell draws the menu. This keeps to ADR 003: untrusted third-party UI stays disabled until the separate-origin broker exists.
- **Audit.** The dispatch writes nothing. The action that follows, such as creating an event or sending mail, is audited by the provider as it already is.

## Requirements

| ID | Requirement |
|---|---|
| CA-R1 | Manifest 1.0.0 accepts the optional contribution `context`. The Registry validates the version 1 point contract profile at admission and serves only compatible host/provider pairs. |
| CA-R2 | The Gateway serves `actions` filtered per user by host visibility, provider visibility and the contribution's permission. Action checks never fail the catalog. |
| CA-R3 | The Shell renders actions through `actions.mount`, re-renders them on each catalog refresh and dispatches only to the provider's workspace route with validated, declared values in memory. |
| CA-R4 | Actions appear and disappear with no rebuild, redeploy or restart of the host or the Shell. |
| CA-R5 | Contacts declares `contact-actions` 1.0.0 and mounts it on the contact view. Calendar contributes Create meeting. Mail contributes Compose email. Each handler pre-fills its composer and saves nothing. |
| CA-R6 | Contracts and SDKs: the manifest schema and contract docs, a `contracts/contextual-actions-v1.md` profile document, Shell v1 OpenAPI and the TypeScript mount-context types are updated together. The SDK generators run `--check`. |

## Acceptance criteria

| ID | Criterion | Measure |
|---|---|---|
| CA-1 | Without Calendar and Mail installed, the Contacts contact view shows no action menu. The browser `actions` array is empty. | Installer Chromium; API response |
| CA-2 | With Contacts open in a member's browser, installing Calendar from the Shell shows Create meeting in that tab within 5 s of activation, with no reload. The Contacts workload keeps the same container ID or Pod UID and start time. Its package release is unchanged. | Chromium timestamped against the activation journal entry; `docker inspect` / `kubectl get pod` before and after |
| CA-3 | A member without Calendar entitlement never sees the action, in the API or the DOM, during the whole test. An attempt to dispatch it fails. | Two concurrent sessions, one ungranted |
| CA-4 | Create meeting opens Calendar's composer with the contact's email as attendee and display name as label. No event exists until the member saves. The saved event is audited by Calendar. | Chromium; Calendar API; Audit ledger |
| CA-5 | The provider receives exactly the declared fields. Extra host fields are dropped. An oversized or malformed value refuses the action and leaves the host unchanged. No value appears in `location`, `history` or any service log. | Shell unit tests; Chromium with a fixture host; log scan |
| CA-6 | Uninstalling or disabling Calendar, or revoking the member's Calendar entitlement, removes the action within 5 s. Contacts stays mounted and usable. A click on a stale menu within that window shows the "no longer available" message and does not navigate. | Chromium timestamped against the commit time; stale-click case forced in a fixture |
| CA-7 | Compose email behaves as CA-2 to CA-6 with Mail. The composer opens with To filled and sends nothing. | Chromium; Mail API |
| CA-8 | Hosts cannot invoke an arbitrary destination. A fixture host that passes a plugin ID, path, URL, another point's action ID or another organization's action ID gets a refusal. The Shell's navigation stays on the host. | Shell unit tests; Chromium fixture |
| CA-9 | The Registry refuses a contribution whose `permission` is not a provider route permission (`REFERENCE_UNKNOWN`), and an invalid `context` (`INVALID_MANIFEST`). It refuses a host point contract outside the version 1 profile (`CONTRACT_MISMATCH`). It omits an incompatible point version and reports it in the diagnostic. | Registry unit and database tests; `contracts/conformance/validate.py` vectors |
| CA-10 | An action check that times out or fails leaves every application in the catalog. | Gateway test with a stalled authorization check |
| CA-11 | CA-1 to CA-7 pass on Compose and on Helm on Restricted K3s, AMD64 and ARM64. | `installer.yml` Chromium phase |

## Increments

1. **Contract, Registry, Gateway and Shell, with Contacts → Create meeting.** CA-R1 to CA-R4 and CA-R6; CA-1 to CA-6 and CA-8 to CA-11.
2. **Contacts → Compose email.** The Mail contribution and handler; CA-7.

## Non-goals

- Server-side actions and actions that run without the provider's UI. An action only opens the provider.
- Actions from untrusted third-party UI before the ADR 003 broker exists.
- Other examples from the directive, such as Create event from email in Mail, Save attachment in Mail, Share via email in Files and Office actions in Files. Each one becomes a contribution in its own application work.
- Per-user layout of action menus, and keyboard shortcuts for actions.
- A push channel. The 2 s catalog refresh already meets the 5 s target.

## Traceability

| Requirement | Acceptance | Implementation | Verification |
|---|---|---|---|
| CA-R1 | CA-9 | `contracts/plugin-manifest.schema.json`, `contracts/plugin-manifest.md`, `contracts/contextual-actions-v1.md`, `components/registry/src/manifest.rs`, Registry catalog query and diagnostic | Registry unit and database tests, conformance vectors |
| CA-R2 | CA-3, CA-10 | `components/gateway/src/browser.rs` (`authorized_catalog`, `applications`), `contracts/shell/v1.openapi.yaml` | Gateway tests; installer Chromium |
| CA-R3 | CA-5, CA-6, CA-8 | `components/shell/src/App.svelte` mount context and action menu; design-system menu | Shell unit tests; Chromium fixture host |
| CA-R4 | CA-2, CA-6, CA-11 | No new mechanism: the catalog refresh | Installer Chromium on Compose and Helm, AMD64 and ARM64 |
| CA-R5 | CA-1, CA-4, CA-7 | Contacts, Calendar and Mail manifests and frontends | Installer Chromium; application suites |
| CA-R6 | CA-9 | Contract documents, `components/sdk-typescript` types, `generate_sdk.py` | `generate_sdk.py --check`; `sdk` job |

## Implementation and evidence

Implemented in [PR #113](https://github.com/fuzzypeanut/fuzzypeanut/pull/113). New releases: Contacts `1.0.0-dev.26` (declares `contact-actions` 1.0.0), Calendar `1.0.0-dev.17` (Create meeting) and Mail `1.0.0-dev.9` (Compose email). Contacts has no code or manifest reference to Calendar or Mail. The Registry serves contributions through `registry_live_contributions` (migration 0034) and checks the point profile at admission. The Gateway filters actions per user within 650 ms. The Shell renders and dispatches them (`contextual-actions.ts`, `ContextualActions.svelte`).

Two browser harnesses prove the behaviour:

- **Shell fixture (`shell-browser` job, mode `FP_TEST_CONTEXTUAL_ACTIONS=1`).** It runs the real Identity, Authorization, Registry and Gateway with a clearly identified test host and test provider (`components/shell/tests/contextual-actions-live.mjs`). It measures appearance against the Registry activation row and withdrawal against the entitlement revocation commit.
- **Installers (`installer` phases `actions` and `actions_withdraw`).** These use real Contacts, Calendar and Mail on Compose and on Helm on Restricted K3s. After disabling Calendar and Mail, `actions_withdraw` checks that Available plugins marks Calendar as disabled. It then re-enables each one from Manage plugins while Contacts stays open, and times the action's return against the Registry activation. It also checks that the calendar and Mail accounts created before the disable survived, and that exactly the two provider workloads were replaced.

| Criterion | Result | Evidence |
| --- | --- | --- |
| CA-1 | Met | Fixture: no menu and an empty `actions` array before the provider is activated. Installers: after Calendar and Mail are disabled, the contact view shows no menu, `actions` and `points` are empty, and the contact can still be edited. |
| CA-2 | Met | Fixture run 50098081334: 2044 ms after activation. Installer run 50279769192 (PR #119) re-enabled real Calendar and Mail from the Shell with Contacts open, with no reload or remount. Create meeting appeared after 1302 ms (Compose AMD64), 1687 ms (Compose ARM64), 634 ms (Helm AMD64) and 2188 ms (Helm ARM64). Compose email appeared after 1319, 622, 2285 and 752 ms. The Contacts workload (container ID or Pod UID and start time) and its activation were unchanged. Any reload of the Contacts tab fails the phase (see the deviations below). |
| CA-3 | Met | Fixture: an ungranted member watched the host the whole time, with a DOM observer and the API. It never received the action, and the Gateway refused its provider route and module. Installers, run [50939824877](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/50939824877) on Compose and Helm, AMD64 and ARM64: a concurrent member holding `members` and the role `no-calendar` (deny `org.fuzzypeanut.calendar.personal`) never received or drew Create meeting in 3 to 4 catalog answers in `actions` and 12 to 24 across disabling and re-enabling Calendar and Mail in `actions_withdraw`. Compose email stayed offered to it, and its Calendar route and module were refused. |
| CA-4 | Met | Installers, AMD64 and ARM64, Compose and Helm: the composer is pre-filled, no event exists before Save, and Calendar audits the saved event. |
| CA-5 | Met | Shell unit tests (`tests/contextual-actions.mjs`) and the fixture. Only the declared fields arrive. Oversized and malformed values are refused. No value appears in the address bar, in history or after a reload. A scan of the Gateway, Registry, Authorization and Identity logs finds none. |
| CA-6 | Met | Fixture: withdrawal 1347 ms after the entitlement revocation commit, and a stale click shows the message without navigating. Installers: disabling Calendar, then Mail, removes each action within 5 s of the confirm click (earlier runs measured 0.8 s to 2.4 s). The Contacts tab stays mounted, a stale menu shows "This action is no longer available.", and the platform and Contacts workloads keep the same IDs and start times. |
| CA-7 | Met | The composer opens with To filled and nothing is submitted, on Compose and, since run [50939824877](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/50939824877), on Helm, AMD64 and ARM64: `helm.sh` approves a GreenMail server with `suite.sh mail-servers` and connects the mailbox, so the To check runs there too. |
| CA-8 | Met | Shell unit tests and the fixture: anchors naming a plugin, an action ID, a path, a URL or an undeclared point, or sitting outside the host, stay empty. |
| CA-9 | Met | Registry unit tests and the `contracts/conformance/validate.py` context vectors. |
| CA-10 | Met | Gateway test `a_stalled_or_failed_action_check_drops_only_that_action`. |
| CA-11 | Met | Run [50939824877](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/50939824877) (PR #136): CA-1 to CA-7 pass in the installer `actions` and `actions_withdraw` phases on Compose (`clean-install`) and on Helm on Restricted K3s (`helm`), AMD64 and ARM64. |

Deviations and blockers:

- **Re-enable defect (fixed in PR #119, issue #115).** Re-enabling a disabled native application sent no `inputs`, so the controller refused with `WORKLOAD_POLICY`. A re-enable, upgrade or rollback now reuses the inputs of the last activated intent (`0035_release_change_inputs.sql`). Available plugins marks a disabled plugin and points to Manage plugins instead of offering an install that the surviving `registry_intent` row would refuse. Reinstalling a plugin after a full uninstall was refused too; that separate defect, issue #124, was fixed in PR #127 (migration `0036_reinstall_after_uninstall.sql`).
- **Shell reload on a browser network change (fixed in PR #126).** The installer browser shares the host's network namespace. When the controller starts or removes a workload, Docker changes a link on the host. Chromium can then abort an in-flight request with `net::ERR_NETWORK_CHANGED`, and the Shell failed closed by reloading the page, because it cannot unload a module it can no longer confirm. Installer run 50300074231 (ARM64 Compose) recorded this for the catalog refresh, and runs 50268184292 and 50289780464 showed the same symptom. A laptop changing networks would get the same reload. By owner decision of 2026-12-18 ([decisions](../../docs/decisions.md#shell-catalog-refresh-retry-owner-directed-2026-12-18)), the Shell retries a transport-level refresh failure once within the same 1.8 s budget. HTTP refusals, timeouts and a withdrawn module still reload at once. With the catalog retry alone, install-4gib run 50332891248 still reloaded on both architectures when Calendar was disabled. The membership refresh fails closed the same way (a failed refresh clears the organization, which reloads), so it takes the same retry. Run 50347274971 then passed install-4gib, and run 50347269593 passed Helm, on AMD64 and ARM64 with no reload in the `actions_withdraw` phase. The installer's `NOT MEASURED` exemption is removed, so any reload fails the phase. Clean-install run 50421533401 (ARM64) still reloaded Contacts when Calendar was disabled: the catalog refresh (`/api/v1/registry/contributions`) failed with `net::ERR_NETWORK_CHANGED`, and its retry, issued 19 ms later, hit the same network change. The single retry now waits 500 ms first. The wait shares the 1.8 s budget, so the retry keeps most of it, and a budget that ends during the wait reloads without a retry. The installer browser tests now run the browser off the host network, in its own network namespace on Docker's default bridge, and reach the loopback-only Shells through test-only TCP relays (`tools/installer/tests/browser.sh`). Host link changes no longer reach Chromium, so the per-phase network settle and the test-side reload retries are removed.
### Closing CA-11

Done in PR #136 and verified by installer run [50939824877](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/50939824877), which passed on Compose and Helm, AMD64 and ARM64. A maintainer commit fixed the target check: on Helm `suite.sh` names the target `kubernetes`, and `configure.py` reads the exported `FP_TARGET` (`helm`).

- **CA-3 on the installers** (`tools/installer/tests/suite-browser.mjs`). In the `actions` phase the administrator creates a second account in the Administrative Shell, adds it to the organization and to `members`, and gives it the role `no-calendar`, whose rule denies `org.fuzzypeanut.calendar.personal`. Each of `actions` and `actions_withdraw` signs it in to a separate browser context with its own contact open in Contacts. That session records every `/api/v1/registry/contributions` answer and, through an init script and a binding that survive a reload, every Create meeting button the Shell draws. The phase fails if either ever contains Calendar's action. Before and after, the member's catalog serves exactly Compose email, its menu draws only Compose email, a Calendar route answers 403, and the Calendar module that loads for the administrator is refused to it. In `actions_withdraw` the watch spans disabling and re-enabling Calendar and Mail, so it covers CA-2's appearance as well.
- **CA-7's To check on Helm.** Helm had no mailbox because `suite.sh mail-servers` refused Helm: a NetworkPolicy admits address blocks, not host names. On Helm each server in the file now also names its `network` (at most /24, or /64 for IPv6, in canonical form; required on Helm, optional on Compose, and never passed to Mail). `mail-servers` records the networks and ports in `FP_HOME/state/mail-egress.json`, and every later chart release renders them into `fp-egress-profile-mail-destinations`, so the policy survives `install`, `update` and `restore`. `helm.sh` runs GreenMail on Docker's default bridge next to the K3s node, with a certificate for its address. It checks that a server without `network` is refused and leaves no policy, then that the approved server yields a policy with exactly its address and two ports. Then `members` and `actions` run with the mailbox connected, as on Compose. [INSTALL.md](../../INSTALL.md) sections 8 and 14 document it.
- Checked here: `node --check` on the browser suite; `bash -n` and `shellcheck -x` on `helm.sh`, `suite.sh` and `kubernetes.sh` (the same 7 findings as `main`, none new); and `configure.py mail-servers` against a scratch directory. On Helm that run refuses a missing network, a block wider than /24, a block with host bits set and a bare address, and accepts a /32 and an IPv6 /64. It also refuses a dotted mask, a host mask, a padded prefix and a scoped IPv6 address, which Python reads but Kubernetes doesn't. On Compose a server without `network` is still accepted. In every case Mail's document omits `network`. The chart change was not rendered (`helm` was not available).

- **Mail draft.** Compose email opens Mail's composer exactly as New message does. That composer creates a server-side draft, so "nothing is created until the user confirms" holds for sending but not for the draft.

## Dependencies

- [Optional capability rebinding](../Done/optional-capability-rebinding.md) and the [PRD 0004](../Done/0004-shell-design-sdks.md) catalog and mount ABI. Used unchanged.
- [PRD 0031](../Done/0031-installation-from-sources.md) one-click installation, used to install the provider in CA-2.
- The D-2 amendment to [PRD 0012](https://github.com/fuzzypeanut/calendar/blob/main/prds/Done/0012-calendar-proposal.md), under which Calendar requires Contacts. It doesn't block this PRD. A contribution adds no edge either way.
- The `org.fuzzypeanut` rename ([PRD 0040](0040-official-container-distribution.md) D-E) changes only IDs.
