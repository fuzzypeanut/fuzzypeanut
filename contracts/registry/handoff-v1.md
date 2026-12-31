# Registry execution handoff v1

`POST /internal/v1/registry/execution/inspect` is a private HTTPS workload endpoint. The bounded strict request object has string fields `organization`, `request` and `fence`. Authenticate with a short-lived Ed25519 bearer proof whose issuer equals its subject, audience is `fp.registry`, scope is `registry:inspect-execution`, and `org`, `request` and `fence` exactly bind the request. The protected header identifies a currently admitted organization-scoped key by `kid`. Lifetime is at most five seconds.

A 200 response is the current immutable pending-intent snapshot, including exact digest-bound workload references, organization and trust generations, grants and capability bindings. An invalid or withdrawn proof, stale fence, or out-of-scope organization returns 403. Unavailable authoritative state returns 503 within the request lookup deadline. Invalid JSON returns 400. Responses are non-cacheable.

A handoff response has no capability activation or route publication effect. A privileged executor must check current authority at the execution boundary. A separate transaction must verify current policy and authentic runtime observations before activation. Controllers consume this private endpoint without direct registry database access.

Version 1.1 adds `executionPlans`. Its keys correspond exactly to `workloads`
and its resource limits come from the same immutable verified candidate.
Automated execution requires both maps. For development intents prepared before
1.1, reapprove against a new organization generation and prepare a fresh fence
before automatic execution.

Version 1.2 adds `POST /internal/v1/registry/execution/submitted/{target}` for
`compose` and `kubernetes`. It uses the same exact fence request and an
adapter-specific scope `registry:submit-execution:{target}`. A proof for
inspection or a different adapter cannot authorize a submission. The registry
locks the current trust and organization generations and verifies current
signing-key admission within the write. A replay produces the same result and
does not append a duplicate journal entry. A terminal observation denies
replay. Submission records runtime acceptance of the constrained plan. It
confers no readiness, activation, capability or route authority.

Version 1.3 adds `POST /internal/v1/registry/execution/inspect/{target}`.
Executors use `registry:inspect-execution:{target}` before runtime
mutations. If the same fence and adapter have a quarantined or cleaned
observation, this read denies execution even while the organization approval
remains current. A terminal observation for one adapter cannot authorize or
invalidate another adapter's operation. The earlier inspection endpoint
remains available to protected diagnostics.

Version 1.4 adds `POST /internal/v1/registry/execution/running/{target}`.
A `registry:observe-running:{target}` proof records an adapter's observation
that all real workloads in the plan are running. For Kubernetes this includes
the current Deployment generation, owned Pod/ReplicaSet chain, container
status and exact image digest. The Registry applies the submission locks and
revalidates the exact fence, organization generation, publisher trust
generation and signer admission. The second state transition is idempotent.
Application-level readiness, workload-issued identity and activation require
separate verification.

Version 1.5 adds `POST /internal/v1/registry/execution/cleaned/{target}`.
A `registry:observe-cleaned:{target}` proof may report verified removal for
an exact stale or quarantined fence. The signer key must still be admitted.
The Registry serializes cleanup with its existing observations and records
one attributed journal event. A cleanup proof cannot terminate a current
operation in good standing. A transport outage cannot on its own create a
terminal cleanup observation.

Version 1.6 adds `routingPlans` to newly created pending intents. The
Registry projects signed route declarations through the exact approved
permission set before sealing the intent. Destination IDs are manifest
service IDs, scoped by the plugin and organization. HTTP GET also reserves
HEAD. Runtime destinations and active route publication require a separate
activation decision.

Version 1.7 includes `workloadIdentities` on adapter-scoped inspection.
Those expected readiness proof issuers are derived per manifest service
from the exact approved execution and artifact as specified in the
[Identity contract](../identity/v1.md#workload-readiness-proof-verification).
They convey the identifiers an operator or provisioner must use when
admitting runtime keys. Obtaining the plan does not admit any key.

Version 1.8 adds `POST /internal/v1/registry/execution/activated/{target}`.
The controller verifies one fresh, exact workload readiness proof for each
service in the execution. A separately admitted activator signs the
`registry:activate-execution:{target}` operation for the same fence. Its
proof expires no later than the earliest workload proof. Registry
transactionally verifies current trust and organization generations, exact
artifact approval, grants, capability bindings and target running state.
The activation transaction is idempotent for the exact operation. The
catalog eligibility view excludes activation after approval or activator
withdrawal, stale publisher trust or a terminal runtime observation. Route publication
requires a separate gateway decision.

Version 1.9 adds private `POST /internal/v1/registry/routes/resolve`. An
independently admitted gateway key uses scope `registry:resolve-route`,
with the exact HTTP method as proof claim `request` and the SHA-256 of the
canonical path as lowercase hexadecimal claim `fence`. Registry returns
the eligible logical route, adapter target and cryptographically bound
destination identity, candidate digest and exact image digest. It checks the key,
approval, activated candidate, target observation and bound provider
eligibility in the current primary read. The request supplies no upstream
address. Gateway transport, user authorization and resource checks are
separate from this catalog lookup.
Version 1.10 adds `workloadSecrets` and `workloadEgress` to newly created
pending intents. Each maps a manifest service ID to the exact `secretRefs` or
`egressProfiles` names in its signed declaration; services that declare none
are omitted. The names carry no values, destinations or approval. An executor
must deliver only inputs the operator approved for the exact organization and
plugin, and fail closed otherwise.

Version 1.11 adds `workloadIndexes` to newly created pending intents. When a
service's signed image digest names an OCI image index, the Registry approves
the single manifest for the intent's architecture and records it in
`workloads`, as before. `workloadIndexes` maps that service to the signed index
digest. Services signed by a single manifest are omitted. Workload identities
are still derived from the `workloads` entry. An image store that keeps the
index, such as Docker's containerd store, addresses the image only through the
index. Such an executor must run the index reference for the node's platform,
and only after verifying that the index's one image manifest for that platform
is exactly the approved one. Route destinations keep publishing the
`workloads` entry, so a Gateway's workload configuration must name that
approved platform manifest reference, not the signed index reference.

Version 1.12 adds provisioning (PRD 0031). An approval made through Shell
installation carries `inputs`: `egress` maps each requested egress profile to
the operator profile bound to it, and `secrets` maps each secret reference to
its source, `generated`, `administrator` or `operator`. Approval fails with
`EGRESS_BINDING_REQUIRED` or `INPUT_REQUIRED` when a binding or source is
missing. A pending intent prepared from such an approval includes `inputs`
and `provisioning`, which maps each manifest service to `database`,
`migration` and `generatedSecrets`. Intents without `inputs` keep the
operator-file approvals of earlier versions and are not provisioned. A Shell
re-enable, upgrade or rollback whose command carries no `inputs` is approved
with the `inputs` of the plugin's last activated intent, so a release change
keeps the bindings the administrator approved (issue #115). The fence of such
a release change has no sealed administrator inputs: the take endpoint returns
an empty `inputs` list for it, and the values delivered at installation stay
in place.

A Shell or source installation of a plugin is refused with
`OPERATION_CONFLICT` only while the organization holds the plugin: it is
approved, it has an intent that no completed uninstall at or after the
intent's organization generation retired (installed, disabled or uninstall
pending), or a confirmed purge of its retained data has not completed. After
a retained uninstall the plugin installs again and its provisioned database is
reattached; after a completed purge it installs afresh. Earlier intents stay
as history (issue #124).

`POST /internal/v1/registry/execution/provisioned/{target}` records one
provisioning step. The request has the exact fence fields plus `step`
(`roles`, `database`, `grants`, `migration:<service>`, `generated-secrets`,
`egress`, `runtime-credential` or `done`), `state` (`running`, `done` or
`failed`) and, only when failed, `code`: `DATABASE_PROVISIONING_FAILED`,
`MIGRATION_FAILED`, `INPUT_REQUIRED` or `EGRESS_BINDING_REQUIRED`. It requires
the admitted controller key with scope `registry:record-provisioning:{target}`.
Activator, route and catalog keys cannot record. The fence must be current,
its snapshot must include `provisioning`, and no terminal observation may
exist. A replay returns the same result. Registry journals each change to
`done` or `failed`. The `reconcile` queue holds a provisioned fence back until
its `done` step is recorded.

Version 1.13 (PRD 0031 increment 3) adds `workloadAudit` to the execution
snapshot. It maps each service whose signed definition declares `audit: true`
to `true`; other services are omitted. A controller that enrolls workload
credentials gives such a service an Audit writer key bound to the
organization. Route resolution adds `host` and `port` to `destination`, so a
Gateway can reach a workload it has no configuration entry for. `port` is the
service's approved workload port; without one the route is unavailable.
`host` is the controller's workload name for the service:

- `execution` is the first 16 bytes, as lowercase hexadecimal, of SHA-256 of
  `<organization>/<request>/<fence>`;
- `host` is `fp-` followed by the first 16 bytes, as lowercase hexadecimal, of
  SHA-256 of `<execution>/<service>`.

Test vector: organization `org-vector`, request `request-vector`, fence
`6f1c2b9e-0c55-4e0e-9a5e-2f0b8d6c4a11` and service `api` give execution
`2c39664c82328f67beda987e18c46246` and host
`fp-b0a1bd99dbc7ffcf725647386decdb00`. The Gateway appends its configured
`workloadDomain`, if any, and still checks `candidate` and `image`. A static
`workloads` entry, when present, takes precedence.

Version 1.14 adds private `POST /internal/v1/registry/capabilities/provider`
for platform protocols that an application serves, such as CardDAV and
CalDAV ([DAV capability 1.0](../capabilities/dav-v1.md)). The request is
`organization`, `name` and `range`. `name` is a capability's local name:
lowercase letters, digits and hyphens, at most 63 characters. The gateway key
signs scope `registry:resolve-capability` with `request` `capability` and
`fence` equal to `name`. The key needs the same route-lookup admission as
route resolution. The provider is the one eligible application whose signed
manifest provides the capability `<its plugin ID>.<name>` at a version in
`range`, through an approved route that allows `GET`. The response is
`pluginId`, `candidate`, `version` and `path`, the route prefix. No provider
returns 404 `CAPABILITY_UNAVAILABLE`. More than one returns 409
`CAPABILITY_AMBIGUOUS`, and the caller must not choose. The Gateway still
resolves and authorizes each request path below `path` through route
resolution and checks that it names the same plugin and candidate. Since
1.15 an administrator's selection decides here too: when a provider was
selected for `<owner>.<name>`, only its selected release answers, whatever its
category, and the owner does not. `<owner>` is the ID of an application whose
signed package, staged on this installation at any time, provides that
capability. A selection for any other capability that ends in the same name does
not count.

Version 1.15 (PRD 0054) adds private `POST /internal/v1/registry/capabilities/binding`
for calls addressed to a capability. The request is `organization`,
`capability` (the full ID) and `major` (1 or more). The gateway key signs scope
`registry:resolve-capability` with `request` equal to the capability and
`fence` equal to `v<major>`, and needs the same route-lookup admission as route
resolution. The response is `pluginId`, `candidate`, `version` and `path` of
the one offer that binds. When an administrator selected a provider, only the
selected release binds; otherwise only the package that owns the ID does. No match
returns 404 `CAPABILITY_UNAVAILABLE`, more than one 409
`CAPABILITY_AMBIGUOUS`. The Gateway resolves and authorizes the request below
`path` through route resolution and checks plugin, candidate and prefix.

Version 1.16 adds `POST /internal/v1/registry/execution/withdrawn/{target}`.
A controller signs `registry:withdraw-running:{target}` for a fence that is
still current before it removes the workload. The Registry takes the
organization lock that activation takes, so exactly one comes first. With
`state` `submitted` the running report no longer counts and activation is
refused until the controller reports a running workload again; a running report
whose proof expires no later than the proof of the withdrawal changes nothing.
With `state` `activated` an activation came first and stays. A stale, unknown,
quarantined or cleaned fence is denied. A controller that gets no answer may
still remove the workload; it repeats the withdrawal first for longer than a
proof is valid.

Version 1.17 (PRD 0100) adds private `POST /internal/v1/registry/services/resolve`
for [calls between applications](../services/v1.md). The request is
`organization`, `consumer` (a plugin ID), `interface` (an interface or
capability ID), `major` and optionally `provider` (a plugin ID). The gateway
key signs scope `registry:resolve-service` with `request` equal to `consumer`
and `fence` equal to the lowercase hexadecimal SHA-256 of the exact body, and
needs the same route-lookup admission as route resolution. The response is
`consumer` and `providers`:

- `consumer` has `active`, whether the plugin serves in the organization now,
  and, when its signed manifest consumes the interface with `providers` and a
  range that can hold this major version, `use` (`one` or `many`),
  `candidate` and, if declared, `returnPath`, the prefix of its return route,
  and `returnOperations`. `installation` is
  absent only when the organization never had the plugin.
- `providers` lists at most 100 serving offers with `pluginId`, `name`,
  `installation`, `candidate`, `version`, `path`, `operations` and `selected`. Every offer has this major
  version and lies in the consumer's range. It is empty when `use` is absent.
  `selected` is `true` for each offer of a `many` use, and for a `one` use
  only for the offer that binds by the rules of 1.15. With `provider`, only
  offers of that plugin are returned.

`operations` and `returnOperations` list the operations of the contract file as
`method`, `path` (a template below the prefix) and `kind`: `member`, `call` or
`return` as marked, at most 64, and `browser` for one without a mark, at most
64 or none. `installation` counts the installations of the plugin in
this organization from 1. It only grows, also after a purge, and is never used
again. A completed uninstallation ends one; an upgrade, a
rollback, disabling and a replacement by an update of the platform keep it.

The execution snapshot has `workloadServices`. It maps every service of an
application to `true` whose manifest has a use with `providers`, an offer with
`interface`, or an offer whose contract file marks operations for calls between
applications. The controller gives such a workload the address of the Gateway's
private listener and, on Kubernetes, the network rule for it. The map is empty
for other applications and absent in intents created before 1.17.

An interface has no owning package, so a `one` use binds nothing until an
administrator selects a provider. An offer appears only through an approved
route. A plugin never appears as its own provider. A missing consumer is
`active` `false` without `use`, the same as one of another organization.
More than 100 offers return 503 and never a part of the list. The Gateway
resolves every request path below `path` or `returnPath` through route
resolution and checks plugin, candidate and prefix, as for a capability.

`POST /internal/v1/registry/providers/administration` follows the catalog
administration envelope below with `request` `provider-admin`. Without
`change` it returns the managed capabilities, their providers, declared
limits, last connection tests, consumers, the revision and the latest 20
changes. `change` has `operation` (`test`, `select` or `reset`), `capability`,
`revision`, `requestId` and, except for `reset`, `pluginId` and `candidate`.
The administrative Gateway runs the connection test itself and adds `code`
(`ROUTE_UNAVAILABLE` or `WORKLOAD_UNAVAILABLE`) when it failed. An exact replay
returns the original revision and records nothing.

### Native catalog administration

`POST /internal/v1/registry/catalog/administration` accepts the organization, canonical actor ID and an optional `disable` command with `plugin`, `generation` and UUID `requestId`. After checking the current organization grant, the administrative Gateway signs the exact body using `registry:catalog-admin`. The proof's `org` matches the requested organization, `request` is `catalog-admin`, and `fence` is the lowercase hexadecimal SHA-256 digest of the body. Registry requires a separately admitted catalog key for the organization. A read returns the generation and approved plugin digests. A disablement compares the catalog generation and returns the committed generation. Exact replay returns that original generation and does not append a duplicate journal entry.

`POST /internal/v1/registry/catalog/permissions` uses the same envelope and key with `request` `permission-catalog`. The body has `organization` and `actor`. It returns `plugins`: the installed plugins of the organization, also disabled ones, each with `pluginId`, `name`, `version`, `candidate`, `state` (`active` or `disabled`) and `permissions` (`id`, `description`, optional `name`, and `routes`, the IDs of the routes that it opens). With `release`, a plugin ID, it returns instead what the signed package of the release that the organization confirmed last says: `candidate`, `reported`, `defined`, the permission IDs, and `replacements`, each with `from`, `action` and `routeId`. The Gateway completes the commands `decideSetAside` and `replaceActions` with this answer and accepts none of it from a browser, because Authorization cannot tell which permission replaces which. The browser names the `candidate` that the administrator reviewed, and the Gateway refuses the command if this one differs. It also refuses while `reported` is false: Authorization has not confirmed every event of the plugin yet, and a late one could undo the answer. Without such a release the answer is `404` with `NO_RELEASE`.

## Permission events

The Registry reports to Authorization what happens to the permissions of a plugin: `POST /internal/v1/authorization/permission-events` with `eventId`, `organizationId`, `pluginId`, `kind`, `installation`, `withdrawn` and `defined`. The proof has the scope `authorization:permission-lifecycle`, names the issuer as subject and binds the organization and the SHA-256 digest of the body in `command_digest`.

| `kind` | When | Effect in Authorization |
| --- | --- | --- |
| `uninstalled` | An uninstallation is complete | The access to the `withdrawn` permissions is set aside until an administrator answers. Refusals stay in force. |
| `purged` | The data owner's receipt is verified | The access, the refusals and what was set aside are deleted. Audit keeps its records. |
| `released` | Another release is active. `withdrawn` can be empty | The access to the `withdrawn` permissions is set aside for a rollback. What was set aside for the permissions in `defined` is deleted. |
| `rolledBack` | An earlier release is active again, by the precedence of Semantic Versioning | The access to the `withdrawn` permissions is deleted. What was set aside for a rollback returns, as far as the release has it in `defined`. A refusal of a `withdrawn` permission becomes one of the permission that it replaced. An exact one for a route becomes one for each route for which somebody has or had that permission. Without such a route it is not written: nobody can use one with that permission then. |

- `installation` counts the installations of the plugin in the organization from 1. An upgrade, a rollback, disabling and a replacement by a platform update do not start a new one.
- If a release has both a permission and the one that replaces it, a rollback to it leaves the new permission with the people who got it as a replacement.
- The event is recorded in the transaction of the change. It is sent until Authorization confirms it, in order for each plugin. The same `eventId` applies once.
- Until Authorization has confirmed `uninstalled` or `purged`, the Registry refuses every new approval and installation of the plugin (`PERMISSIONS_PENDING`, or `OPERATION_CONFLICT` in the Shell). Its routes are closed anyway.
- An uninstallation with `--replacing` is a step of a platform update and reports nothing. If the update never installs the plugin again, its access stays in the policy and has effect again at the next installation.
- Configuration: `FP_AUTHORIZATION_ORIGIN`, `FP_AUTHORIZATION_CA_FILE`, `FP_AUTHORIZATION_ISSUER` and `FP_AUTHORIZATION_KEY_FILE`, all or none. Without them the events wait, and an uninstalled plugin cannot be installed again.

## Native installation queue

The private endpoint `POST /internal/v1/registry/execution/native-queue/{target}/{phase}` uses the existing signed handoff envelope with request `native-install` and fence `queue`. A `reconcile` request requires an admitted controller key and scope `registry:list-native-installs:{target}`. An `activate` request requires the separate activator key and scope `registry:activate-execution:{target}`. The response binds the organization and adapter and returns request IDs and fences for that queue. Registry queues only installations recorded for the deployment-configured adapter. Activation sees current running observations and still requires the normal proof-based activation operation. Reconciliation can also find withdrawn work for exact cleanup. A `provision` request (1.12) uses the controller key and scope `registry:list-native-installs:{target}`. It returns the current fences whose snapshot includes `provisioning` and whose `done` step has not been recorded, each with `completed`, the steps already done. An `active` request (1.16) uses the same key and scope. It returns the eligible activations of the adapter whose fence is current, each with `pluginId` and `services`, the service names of its workloads, so that the controller can start a missing one again.
