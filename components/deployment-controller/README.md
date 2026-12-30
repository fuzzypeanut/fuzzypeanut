# Deployment controller

`fp-deployment-controller render-isolated compose|kubernetes` reads one bounded JSON workload plan on stdin. The plan names the scoped namespace, workload, explicit repository and SHA-256 image digest, CPU limit in millicores and memory limit in MiB.

The renderer emits a no-network Compose workload or a Kubernetes deployment paired with a deny-ingress and deny-egress policy. Apply Kubernetes output only to a dedicated Restricted namespace with no overlapping network permits. The render operation has no daemon credentials and performs no execution. Gateway routes, activation, scoped connectivity, trust checks and durable reconciliation are separate controller obligations. Do not apply output from a caller-supplied plan as authorization. The authenticated controller must obtain its plan from current sealed registry state and verify staged digests at execution.

Build with `docker build -t fuzzypeanut-deployment-controller:templates components/deployment-controller`.

The live fixture in `tests/live_fixture.py` exercises the administrator-operated path. It needs the isolated TLS database fixture, an extracted registry executable under `/live/bin`, staged OCI blobs under `/live/blobs`, a pinned image reference under `/live/image`, writable `/live/state`, and the contract directory and pinned test wheels. The fixture signs a synthetic manifest that binds real OCI bytes. Run `prepare`, render the resulting workload digest, and use the isolated Compose and Restricted Kubernetes targets to start the image. Run `resume` in a fresh fixture process and `observe` after checking both runtimes. Revoke with `withdraw` while they are still running. Remove only the generated workload objects, check their absence, then run `clean`. All credentials and signing materials are synthetic. This procedure provides live evidence for manual deployment and has no gateway or application activation.

`inspect-handoff ORG REQUEST FENCE` obtains a current pending-intent snapshot from the private Registry API. Configure `FP_REGISTRY_ORIGIN`, `FP_REGISTRY_CA_FILE`, `FP_CONTROLLER_ISSUER`, `FP_CONTROLLER_KEY_ID` and `FP_CONTROLLER_PRIVATE_KEY_FILE` in the protected controller environment. The key file is a PKCS#8 DER Ed25519 private key. The client pins the configured CA and disables redirects and proxies. Keep its identity and secrets outside the renderer, gateway and application plugins. The response alone does not publish routes or perform an adapter action.

### Isolated automatic execution

`reconcile-isolated TARGET ORG REQUEST FENCE` reconciles one operator-prepared
fence. `watch-isolated` repeats the same operation with a one-second delay
between passes. A supervisor can restart the command with the same arguments.
The exact fence and image/resource plan persist in the Registry. Deterministic
workload names and execution labels let a new process discover orphaned
objects without starting a second copy. The Registry verifies current authority
before each create or start and again before the controller reports submission.

Run the Compose adapter only as the dedicated management agent with its daemon
socket at `/run/fp/docker.sock`. Stage the approved child digest on that engine
before reconciling. The agent sends fixed typed container operations to the
local engine. Keep the socket out of the registry, gateway and plugin containers.

Run the Kubernetes adapter with a dedicated service account and set
`FP_WORKLOAD_NAMESPACE` to its dedicated Restricted target namespace. An
optional `FP_INSTALLATION` (1 to 63 lowercase letters and digits) adds the label
`fuzzypeanut.io/installation` to every object it creates, so the installer
removes exactly its own objects from a shared namespace. Its
Role needs get, list, create and delete on Deployments, get, list and create on
NetworkPolicies, get on ReplicaSets and list on Pods in the target namespace. Keep admission enforcement enabled
and exclude other controllers and policies that could inject credentials or
allow traffic for the isolated workloads. The adapter uses the projected
service account token and CA only for Kubernetes API access. The managed
plugin pods receive no service account token.

On an unsuccessful reconcile, the adapter removes only objects labeled with
that exact execution identity. It removes nothing when the Registry did not
answer (`HANDOFF_UNAVAILABLE`): a workload goes on running until the Registry
denies its fence, which it does on the first pass after it is back if the
approval was withdrawn in the meantime. While the Registry is away no new
workload starts. There are two more exceptions on Docker Compose: the engine
did not answer in time (`ADAPTER_UNAVAILABLE`: 3 seconds for a look, 60 for a
change, because the engine breaks a start off when the request ends), and the workload's settings
lack a database URL that can be restored (`DATABASE_PROVISIONING_FAILED`). In
both cases the Registry confirmed the fence earlier in the same pass. The next
pass goes on from what is there. Any other failure removes the workload. If the
Registry has not denied the fence, the controller first withdraws its running
report (handoff 1.16), so an installation whose workload goes is not activated.
It repeats that for ten seconds if the Registry does not answer, and then
removes the workload without it; the repair below ends what an activation
between the Registry's return and the controller's next pass can leave.
Kubernetes foreground deletion retains the
deny policy during Pod termination. These policies have a lifecycle tied to the
dedicated namespace and must be removed by the operator after confirming their
pods are gone. The controller reports terminal cleanup only after the adapter
confirms workload removal and Registry confirms a stale or quarantined fence.
Submission confirms the constrained runtime accepted the plan.
A running observation records the exact runtime workload after checking its
backend status. Kubernetes also checks Pod ownership through the ReplicaSet
and Deployment, along with the exact reported image digest. Authenticated
workload readiness, capability activation and gateway publication are separate
gates.

Two limits remain. Nothing stops two controllers, or a controller and
an operator's `reconcile-connected`, from working on the same execution at the same time; that
needs a lock for each execution. And a migration container that can never
start is created again on every pass, with the reason only in the controller's
log; that needs a limit and a failure recorded at the Registry.

Use `inspect-handoff TARGET ORG REQUEST FENCE` for the adapter-scoped plan
and expected workload identity names used by the readiness proof contract.

Run `watch-native-installs TARGET ORG` with the existing reconciliation identity and adapter permissions. Run `watch-native-activation TARGET ORG` in the protected readiness environment with the existing, separately admitted activation key. Both commands poll the private Registry for browser-created requests recorded for that organization and adapter. The first reuses connected reconciliation and exact owned cleanup. The second selects running workloads and reuses the authenticated readiness challenge and activation operation. Project and admit workload credentials through the existing deployment process. The watchers neither generate those credentials nor publish an application before readiness.

The native install queue closes an active request and rediscovers it after approval withdrawal for exact cleanup. For active requests `watch-native-installs` only looks, every ten seconds, whether each workload is there: on Compose a container that runs or is paused, on Kubernetes the Deployment and its Service, whatever the number of its Pods. An error at one installation is logged and does not keep it from looking after the others. It starts a missing one again through the normal path, which asks the Registry before each creation. A failure there removes nothing. An installation that was disabled or uninstalled meanwhile is denied, and cleaned up as usual. The pause after an attempt grows from ten seconds to ten minutes, except after one of less than a minute that the engine or the Registry did not answer in time, and starts anew after the workload ran for five minutes. The log has one line when a workload is found missing, one when it is there again, and one when the reason of a failure changes. The first look comes one minute after the start of the controller.

A controller from before handoff 1.16 does not withdraw its report, also beside a Registry that would take it. An activation can then still become active although that controller has removed the workload, and nothing starts the workload again until a newer controller runs. `suite.sh update` never runs the two together. On both targets it first stops the controller, then the applications and all other services (`quiesce`), takes the backup, migrates the databases and only then starts the new release (`start_platform`), whose controller replaces the old container or Pod. If the old controller does not stop, the update ends there, before the backup and the migrations. `rollback` also removes the running release before it starts the earlier one. Whoever replaces the components one by one replaces the controller before the Registry: this controller works with an older Registry, only without the withdrawal.

`hold-repairs`, run in the controller's container, prints `held` and keeps the watcher there from starting anything again until its standard input ends, or for three hours. `suite.sh` holds the repairs while a command that starts or restarts applications works. An attempt that is under way ends first; if that takes longer than a minute, the command goes on with a warning. `stop`, `remove`, `restore`, `update`, `rollback` and `reissue-certificates` do not depend on a hold: they stop the controller before the applications; during a backup's pause the controller itself is stopped.

Use the per-fence watch command to compare the complete definition of a workload after activation.

`verify-workload-readiness TARGET ORG REQUEST FENCE SERVICE CHALLENGE` reads
a signed workload readiness proof from stdin. Set `FP_IDENTITY_ORIGIN` and
`FP_IDENTITY_CA_FILE` to the private Identity authority. The controller
obtains the expected principal from Registry, verifies the proof at Identity
and rechecks the fence before returning the exact workload and challenge.
The caller generates and binds the challenge before requesting a proof.

`activate-workloads TARGET ORG REQUEST FENCE` accepts a JSON array on stdin with
one challenged workload proof per service
(`[{"service":"api","challenge":"…","proof":"…"}]`). The controller verifies the entire set
before submitting a catalog activation. The Registry requires an independent
key admitted with `catalog controller-key admit-activator`. Configure its
`FP_ACTIVATION_ISSUER`, `FP_ACTIVATION_KEY_ID` and
`FP_ACTIVATION_PRIVATE_KEY_FILE` in the activation process. Ordinary
execution agents use their existing inspection and observation keys.

## Connected execution

Use `reconcile-connected` and `watch-connected` with the same target, org,
request and fence. The current signed intent must declare each service port.
Provision separate TLS and Identity readiness credentials per expected
workload principal. The credential bundle contains `tls.crt`, `tls.key`,
`gateway-ca.crt`, and `readiness.pk8`. Only the operator provisions or
rotates those credentials. Admit its readiness key through Identity's
authoritative workload-key interface.

Compose mounts each file read-only from
`${FP_CONNECTED_CREDENTIAL_ROOT}/<workload-identity>/`. Mount the root
read-only into the controller at the same host path. Supply the immutable ID
of an operator-owned internal Docker bridge in `FP_CONNECTED_DOCKER_NETWORK`.
Only use a bridge whose members are explicitly approved peers of the security
boundary. The adapter publishes no host port.

An application that takes part in calls between applications (the snapshot's
`workloadServices`, PRD 0100) also gets the address of the Gateway's private
listener in `application.json`. Set it in `FP_WORKLOAD_SERVICES_ORIGIN`. On
Compose the workload joins the internal bridge whose ID is in
`FP_SERVICES_DOCKER_NETWORK`; on Kubernetes its egress policy gets the rule for
port 8445. No other workload gets either. Without these settings such an
application is refused; all others run as before.

On Kubernetes use `kubernetes/connected-admission.yaml` with Restricted Pod
Security Admission. Label the workload namespace
`fuzzypeanut.io/connected-workloads=true`. Allow the agent get, list, create
and delete for Services within that namespace. Provision a workload Secret
named `fp-workload-<first 48 hex digits of the bound principal>` in that
namespace. The agent requires no Secret read permission. Workload Pods use
an internal ClusterIP service. NetworkPolicy permits only gateway and
activator pods in the `fuzzypeanut-system` namespace. The controller's policy
denies workload egress. The installer must control the namespace and
component labels.

For an application that requires runtime configuration, put
`application.json` in that same fence-bound Secret and list the exact
`fp.workload.<hash>` identity in the controller's whitespace-separated
`FP_KUBERNETES_APPLICATION_CONFIG` setting. Existing credentials-only
workloads keep the four-file projection. For a data service or authorization
dependency, an operator with NetworkPolicy update permission can install a
separate egress-only policy named `fp-egress-<workload suffix>`. It selects
only that workload and admits explicit ports and operator-approved peers.
Keep NetworkPolicy update and Secret permissions away from the controller
role. Provision these inputs before execution and retire them with the
fence. Automated key, application configuration and egress provisioning
remain outside this procedure.

### Application secrets and egress profiles

A connected service may declare `secretRefs` and `egressProfiles` in its
signed manifest. Registry 1.10 copies those names into the intent as
`workloadSecrets` and `workloadEgress`. The names grant nothing. The
operator approves them in a read-only file named by
`FP_APPLICATION_INPUT_POLICY`:

For a service in the intent's `workloadIndexes` (Registry 1.11), the Docker
adapter addresses the image by the signed index digest. It inspects that
reference with `manifests=true` (Engine API 1.48, Docker 28 or later) and
requires the engine to list the index digest, no image volumes, and exactly one
locally available image manifest for the node's platform, equal to the approved
`workloads` digest. It then creates the container with `platform=linux/<arch>`.
Older engines omit the manifest list, so the adapter refuses the workload with
`ADAPTER_IMAGE_UNAVAILABLE`. The Kubernetes adapter keeps the approved platform
manifest reference, which registries resolve directly.

```json
{"egressProfiles": {"mail-destinations": {"composeNetwork": "<64-hex Docker network ID>"}},
 "approvals": [{"organization": "org-a", "plugin": "org.fuzzypeanut.mail",
                "secretRefs": ["mail-credential-key"], "egressProfiles": ["mail-destinations"]}]}
```

The controller refuses a service with `WORKLOAD_POLICY` when the setting is
absent, the organization and plugin have no approval, a declared name is
not approved, or a profile has no definition for the target. A configured
file that is missing, oversized or malformed is `ADAPTER_CONFIGURATION`.
Isolated (non-connected) workloads cannot receive inputs.

Values live in one application-scoped location per organization and
plugin. `fp-deployment-controller application-scope ORG PLUGIN` prints its
name, `fp-application-<48 hex>`. It holds `secret.<name>` for each secret
reference and `egress.<name>.json` for each egress profile. The egress
document is the operator's statement of approved destinations, written in
the format the application documents. The workload sees
`/run/fp/application/secrets/<name>` and
`/run/fp/application/egress/<name>.json`, read-only, group 999.

- Compose: create the directory under `FP_APPLICATION_INPUT_ROOT` (default
  `/run/fp/application-inputs`) and mount that root read-only into the
  controller at the same host path. Files must be regular files of at most
  1 MiB with no world permissions; use owner root or the operator, group
  999 and mode 0440. Otherwise the controller reports
  `APPLICATION_INPUT_UNAVAILABLE` and starts nothing. It checks metadata
  only and never reads the values. Each egress profile's
  `composeNetwork` is an operator-owned local bridge, distinct from the
  connected network; the controller attaches it before the first start
  and verifies the exact network set on every pass. Docker cannot filter
  destinations on a bridge, so the network design determines reachable
  destinations; route it through filtering egress when hosts must be
  constrained at the network layer.
- Kubernetes: create a Secret with the scope name in the workload namespace,
  with the same keys. The controller still needs no Secret read
  permission. It projects only the declared keys with mode 0440 and
  `fsGroup` 999; kubelet will not start the Pod while a key or the Secret is
  missing, so the workload never becomes ready or active. For each approved
  profile, the Pod receives label `egress.fuzzypeanut.io/<name>: approved`.
  The operator installs one egress NetworkPolicy per profile, named
  `fp-egress-profile-<name>`, that selects only that label and admits
  explicit ports and address blocks. Without that policy the controller's
  deny policy still blocks egress. `kubernetes/connected-admission.yaml`
  admits the extra `application-inputs` volume only with the scoped Secret
  name, the declared key and path forms and a read-only mount at
  `/run/fp/application`, accepts no other Pod labels than the workload and
  `approved` profile labels, and admits profile policies only from a user
  allowed to update NetworkPolicies.

Approval, values and network policy remain operator-only. Rotate a value by
replacing it in place (Compose files keep their inode) or updating the
Secret, then restart the workload. Withdraw an approval to stop the next
reconcile; the controller removes the fence-owned workload on refusal.

### Provisioning (PRD 0031)

An intent approved through Shell installation (Registry handoff 1.12)
carries `inputs` and `provisioning`. For such a fence, the administrator's
bindings replace the operator file's `approvals`. The operator file then
needs only `egressProfiles`, whose entries may also name `destinationFile`,
an absolute path to the destination document delivered for that profile.
Fences without `inputs` keep the operator-file path described above, which
installer-provisioned applications use. `watch-native-installs` provisions
pending fences from the Registry's `provision` queue before reconciling
them. Reconciliation of a provisioned fence waits until its `done` step is
recorded.

Provisioning connects as `fp_provisioner` with the URL in
`FP_PROVISIONER_URL_FILE`, which must name database `fp_provisioner` and
`sslrootcert`. `provision-provisioner.sh PASSWORD_FILE` (beside
`provision-db.sh`, run by the PostgreSQL administrator, PostgreSQL 16 or
later) creates the role with CREATEDB and CREATEROLE but not superuser.
`configure.py provisioner` writes the password and the controller URL. The
steps are `roles`, `database`, `grants`, `migration:<service>`,
`generated-secrets`, `egress`, `runtime-credential` and `done`. Each step is
recorded at the Registry and repeats safely under an advisory lock. The
database is created with connection limit 0 and opened only after its
grants. The migration runs as described in
[the manifest contract](../../contracts/plugin-manifest.md#provisioning-and-migration-invocation):

- Compose: a container `fp-migrate-<32 hex>` on the PostgreSQL network
  `FP_POSTGRES_DOCKER_NETWORK`, with its URL and CA in a directory under
  `FP_APPLICATION_INPUT_ROOT`, which the controller mounts read-write.
- Kubernetes: a Pod of the same name in the workload namespace, its URL in
  Secret `fp-migration-<32 hex>`. `fp-migration-pods` in
  `kubernetes/connected-admission.yaml` admits only that shape. Its only
  egress is the `fp-egress-profile-migration-database` NetworkPolicy.

The migration container or Pod and its credential are removed after every
run, successful or failed; the step record keeps `MIGRATION_FAILED`. The
runtime password is one per plugin, because the database and roles are
shared by every organization that installs the plugin. It is generated
once into `fp-database-<16 hex>/runtime-password` under
`FP_APPLICATION_INPUT_ROOT`, outside every organization's input scope, and
delivered unchanged to every fence. It is not rotated. Generated secrets are written only when absent:
as `secret.<name>` files on Compose, and as immutable Secrets
`fp-generated-<hash>` on Kubernetes, where 409 keeps the existing value.
Delivering the runtime credential on Kubernetes needs controller workload
enrollment (increment 3) and until then fails with
`DATABASE_PROVISIONING_FAILED`.

On Compose, the controller adds a missing `databaseUrl` to a workload's
`application.json` before each start. There, `DATABASE_PROVISIONING_FAILED`
can also mean one of the following. The controller then leaves the workload
and its files as they are.

- **The file cannot be parsed.** Run `suite.sh stop` and correct the JSON. If
  the controller wrote the bundle (it contains `controller-enrollment`), you
  can instead delete the whole `fp.workload.<hash>` directory. Then run
  `suite.sh start`. Without the stop, a running container would keep keys
  that are no longer valid. Never delete only `application.json`: the other
  files make the bundle count as complete, so its remaining settings would
  not be written again.
- **The stored `runtime-password` is missing or damaged.** The steps above do
  not repair this. Keep the damaged file. Only a backup can supply the
  password, and it must hold the one that the database role has now. A backup from before the plugin was purged and installed again, or
  from before the password was reset, holds an old one. The controller would
  write a wrong URL from it, and later starts would keep that URL. With a
  suitable backup, run `suite.sh stop`, put the file back
  (`runtime/application-inputs/fp-database-<16 hex>/runtime-password` in its
  `installation.tar.gz`) with owner 999:999 and mode 0440, and run
  `suite.sh start`. Do not write another password into the file. There is no
  tested repair without such a backup.

Operator commands:

- `provision TARGET ORG REQUEST FENCE` provisions one fence and reports to
  the Registry.
- `provision-snapshot TARGET` provisions from a JSON snapshot on standard
  input and reports to standard output. Tests use it.
- `drop-provisioned PLUGIN DATABASE` drops the plugin's database and roles
  for a retained-data purge. `DATABASE` must repeat the derived
  `fp_a<16 hex>` name as confirmation. It also removes the stored runtime
  password. The Registry purge does not call it (see PRD 0031, increment 4
  notes).

Run `activate-connected TARGET ORG REQUEST FENCE` as the separate activator
with no daemon socket. Set `FP_CONNECTED_PROBE_CA_FILE` and
`FP_CONNECTED_PROBE_IDENTITY_FILE` to the private CA and mTLS identity.
The activator resolves only controller-derived private workload names and
signed ports, sends a fresh challenge over mTLS to
`/.well-known/fp/readiness`, and verifies the proof at Identity. It uses the
same catalog activation function as the manual proof path. A running
observation alone grants neither application access nor route eligibility.

Kubernetes readiness uses the fully qualified Service DNS name. Set
`FP_KUBERNETES_CLUSTER_DOMAIN` when it differs from `cluster.local` and
issue the workload certificate for the resulting name. A transient
unreachable endpoint triggers a bounded retry with a current fence and
a fresh challenge. Authorization denial and unavailable Identity fail closed.
