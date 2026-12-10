# PRD 0003 — Registry, routing and lifecycle

Status is in implementation. Verification and release are separate gates. Record exact commands, results and artifacts before review.

## Scope and entry gate

Catalog, gateway route resolution, durable desired/observed reconciliation and privileged execution adapters.

Dependencies. 0001 deployment and published 0002 contracts for independent work. Verified 0002 identity and authorization evidence gates live gateway and privileged operations. ADRs 004, 007 and 008 govern admission and workload activation.

Non-goals. Shell rendering, untrusted frontend, shared search implementation and application-specific migrations.

## Contracts and security

Registry owns generation and approvals; controller owns journal, fencing state and recovery. Bind lifecycle operations, immutable offline package import/export and supported rollback, strictly validate the manifest, apply the versioned route/operation API and document future Phase 2 cleanup hooks.

Verify publisher signatures and artifact digests, namespace and grants. Constrained deployment templates, isolated daemon access, limited Kubernetes RBAC. Reject unapproved egress or secret grants.

## Acceptance and traceability

| Source | Required observation |
|---|---|
| §§6, 8, 12; C–E, L | Run all semantic vectors and real signature fixtures. Unknown routes/destinations fail closed; graph and grants prevent unsafe activation. Crash/restart at every persisted checkpoint converges or safely quarantines. Disable withdraws route and catalog; uninstall retains data; explicit purge deletes. |

## Verification plan

Use real approved artifacts, real controller/registry integration and both runtime adapters. Inject interrupted operations, stale generations, signature failures, upgrade failures and dependency conflicts.

Provide administrator-operated manual deployment with the same approved inputs and auditable state. Verify interrupted and concurrent reconciliation, drift and idempotence. Enforce Kubernetes admission and workload/security/network policy and service-account restrictions. Exercise trust provisioning, publisher approval, custody, rotation, revocation and emergency removal. Cover subscription withdrawal where the platform supports live subscriptions; shared-service conformance continues in Phase 2.

Enforce ADR 009 structured provider declarations, schema and scope validation, signed provenance and compatibility. Tests must reject self-authorized, incompatible or privilege-escalating provider activation, verify audited authorized selection and test discrete required/optional error paths. Bootstrap-critical trust services remain operator managed independently of normal registry admission.

Reserve fp.ai.* with optional discovery. Validate inference providers through ADR 009 and AI tool declarations through their signed schemas, owner routes and permission references. Admission must not authorize execution. Verify AI-aware plugins can activate without fp_ai and reject forged or overprivileged tool declarations.

Review registry, artifact admission, gateway, reconciliation and deployment adapters as separately evidenced work packages under this PRD. Backend framework is immaterial to admission. Reject incompatible architecture, incorrect child digest and missing workload limits before installation. [Dependency gates](../../docs/prd-dependencies.md)

Verify ADR 015 unified ingress, no new public app listener, arbitrary-destination rejection, route withdrawal, approved internal and outbound paths and denied unauthorized paths in Compose and Kubernetes. Admit external capability wrappers using ADR 009 signed provider requirements.

## Implementation checkpoints

| Slice | Acceptance evidence |
|---|---|
| Registry and capability catalog | Persist generation-scoped activations with current workload and organization authorization. Unavailable or stale catalog state must not expose routes or contributions. |
| Manifest semantics and dependency resolution | Evaluate every Phase 0 vector with real inputs, including strict JSON, namespaced references, exact range rules, optional bindings, method-aware conflicts, cycles and grant restrictions. |
| Artifact admission | Verify offline publisher trust, signed bytes, OCI child digest and all referenced artifacts before catalog inclusion. Revocation quarantines affected packages. |
| Gateway | Resolve only admitted service IDs and paths. Validate authentication, current authorization and expected catalog generation. |
| Reconciliation and adapters | Recover interrupted operations, reject stale generation and fence concurrent work. Prove constrained execution and lifecycle parity in Compose and Kubernetes. |
| Cross-authority workload revocation | Record per-authority commits and denial timing. A failed or unverified target must be withdrawn from routing or quarantined. Retry the incomplete withdrawal without restoring access already revoked. Verify denial within five seconds per committed authority and no recovery resurrection. |

### Initial registry implementation boundary

The registry CLI validates the canonical manifest schema, bounded strict JSON, local namespace and reference semantics, method-aware prefix conflicts, package dependency order and offline signature and byte binding. It is an operator-run verification input to catalog admission. This slice does not grant privileges or activate a package. Organization capability binding, live dependency generation, policy and repository approval, audit integration, and publisher lifecycle remain required before activation.

| Checkpoint | Current verification |
|---|---|
| Local manifest and package dependency validation | AMD64 scratch and emulated ARM64 passed the local suite. Global namespace reservation, capability-provider selection, SDK build attestations and transactional activation remain open. |
| Offline signature and staged byte checks | The suite verified an independently signed fixture, revoked and misbound keys, signature mutation, selected architecture, corrupted layers and symlink rejection. Production artifact policy, publisher lifecycle, all referenced interface semantics and integrated registry admission remain open. |
| Gateway, lifecycle, adapters and cross-authority withdrawal | Pending implementation and Compose/Kubernetes conformance. |

AMD64 registry image size was 2,981,066 bytes. The CLI's median local validation was 5.68 ms over 20 invocations. The test harness recorded a child high-water RSS of 37,176 KiB, which can include pre-exec test-runner memory. No long-running registry service was measured. Both architectures emitted static executables and the ARM64 suite ran under QEMU. Syft and Grype scanned the AMD64 scratch image and locked dependency graph with the previous qualification's pinned tools. Production remains blocked. [Evidence](../../docs/evidence/prd-0003/registry/)

Reproduce with `docker build -f components/registry/Dockerfile -t fuzzypeanut-registry:prd0003 .`. Extract `/usr/local/bin/fp-registry` from a created container and run `components/registry/tests/conformance.py` in the pinned Python fixture image from PRD 0002, with the binary mounted in `/app`, repository contracts mounted in `/contracts` and the locked fixture dependencies installed offline. Use the existing ARM64 musl cross-build image and standalone QEMU wrapper to repeat with the AArch64 binary. The staged OCI test inputs contain digest-verified synthetic layer content and do not exercise workload execution. The broader Phase 0 semantic vectors remain acceptance inputs for the integrated registry.

### Durable catalog checkpoint acceptance

- Preserve the canonical candidate digest and selected OCI child digests from verification. Replayed staging is idempotent, and candidates cannot change at the same plugin version precedence.
- Store publisher trust in registry-owned PostgreSQL. Publisher withdrawals invalidate prior approvals and intents at the authoritative commit.
- Serialize organization approvals and deployment intent creation. Reject stale generations, missing grants, incompatible required dependency or capability bindings, and cross-organization access. Preserve the exact set of grants and artifact identities in each intent.
- Exclude pending intents from the live catalog until an authenticated controller can verify successful deployment and the registry can revalidate activation.

### Durable catalog checkpoint

| Requirement | Evidence |
|---|---|
| Immutable candidates | TLS PostgreSQL test staged a signed candidate, rejected a different digest at equal SemVer precedence, rejected modified staged bytes, and preserved the chosen OCI child digest in the intent. |
| Organization approvals | Missing grants and cross-organization operations were denied. Grant withdrawal and publisher revocation each invalidated prior intent inspection. Revoked signing material could not be restored through trust updates. |
| Dependencies and bindings | A required capability without an active provider was denied. A clearly seeded test catalog provider was selected by exact candidate digest. Interface conformance, authorized provider selection, and live activation are still open. |
| Durable state | Simultaneous intents for the same organization, plugin and generation serialized. Identical replay returned the original snapshot. The runtime could not stage a package under database least privilege. |
| Deployment and activation | Pending intents do not expose executable authority or gateway routes. Authentication, fencing, deployment adapter execution, reconciling an interruption, revocation of active routes and live Compose/Kubernetes parity remain open. |

The PostgreSQL tests use `FP_TEST_CATALOG=1` with the existing isolated Compose PostgreSQL fixture and its client TLS directory. Provision the independent registry database before running the conformance script described above. See the [catalog operator guide](../../components/registry/README.md#durable-operator-catalog) and [container evidence](../../docs/evidence/prd-0003/catalog/).

The revised AMD64 scratch image is 4,811,620 bytes. Median offline validation across 20 process launches was 6.04 ms. The fixture recorded a 56,300 KiB maximum child RSS, which includes potential pre-exec runner memory and is not a service footprint. The linked lock inventory and AMD64 scratch filesystem both recorded zero Grype matches on the 2026-12-03 advisory snapshot. No production gate was changed.

The full TLS catalog suite passed on AMD64 and with the static AArch64 executable under QEMU. The PostgreSQL service ran natively on the AMD64 fixture host for both. The untrusted CA case was rejected. Native ARM64 and PostgreSQL failover behavior remain unqualified.

### Deployment fencing acceptance

- Prepare an execution fence only for a current pending intent, after rehashing the staged package and comparing its signed candidate digest and selected workload digests.
- Serialize lifecycle transitions and persist the exact operation identity across interruption. Repeating the same request is safe. A stale or foreign fence does not advance another operation.
- Keep execution state separate from gateway-visible activation. Approval withdrawal invalidates a prepared execution fence and prevents delayed observations from publishing routes.

- Template renderers must accept typed, digest-only workload inputs and emit private default-deny workloads. Tests must check both targets for omitted host listeners, dropped privileges, scoped namespace and resource limits. Rendering has no execution or activation side effects.

### Fencing and isolated template checkpoint

| Gate | Evidence |
|---|---|
| Pre-execution revalidation | TLS PostgreSQL test rejected changed bytes after initial staging and confirmed revalidation against the signed candidate and pinned child digests. |
| Concurrent and interrupted preparation | Concurrent preparations and separate CLI processes reused the same durable fence. Unknown and foreign-organization fences were rejected. |
| Revocation | Removing approval invalidated both inspection and preparation. No active catalog entry was created. The test exercises withdrawal after preparation. It does not exercise revocation of a running workload. |
| Template isolation | Compose and Restricted K3s accepted the rendered shapes. Tests rejected caller-supplied mounts, ports, arbitrary commands, service-account assignment and unpinned images. K3s admission was a server dry run. |
| Live implementation | Independently authenticated controller calls, fenced executor operations, workload observations and activation, gateway proxying, crash recovery and cross-target runtime conformance remain open. |

Cross-authority key withdrawal and all existing release gates remain open. Pending-intent and fence data cannot be treated as gateway publication. [Evidence](../../docs/evidence/prd-0003/fence/)

The AMD64 registry image measured 4,848,298 bytes and the renderer image 305,901 bytes. The fixture measured 5.74 ms median local manifest validation and 0.41 ms median template rendering over 20 process launches each. These are CLI measurements rather than idle service profiles. Both AMD64 executables were inspected for absence of an ELF interpreter and dynamic dependencies. Syft inventories and Grype scans of both runtime images and both lockfiles reported zero matches against the 2026-12-03 advisory snapshot.

Reproduce registry checks with `FP_TEST_CATALOG=1` and the previously documented TLS PostgreSQL fixture. Run the controller's `tests/conformance.py` in the same pinned Python image, with `fp-deployment-controller` at `/app/fp-deployment-controller` and a writable `/results` mount. Run `docker compose -f /results/compose.json config -q` and `kubectl apply --dry-run=server -f /results/kubernetes.json` in an isolated test cluster with the Restricted `fp-fence-test` namespace. No controller credentials, workload execution or gateway routing are involved in those render tests.

The full fence test over TLS PostgreSQL and the renderer conformance suite also passed with the static AArch64 executables under QEMU. Native ARM64 remains open.

### Live isolated execution acceptance

Use a signed package referencing a real OCI child image. Run it with the controller's isolated plan on Compose and K3s after checking the current execution fence. Record the observed image, workload state, isolation and cleanup. Withdraw organization approval while the workloads are running and verify that resume and re-preparation deny access and create no active catalog entry. A Docker image's embedded volume declarations must not bypass the prohibition on unapproved mounts.

The manual live fixture uses the existing OpenTelemetry Core image as a workload process, with a synthetic signed connector manifest. It resolves the exact linux/amd64 child from the existing infrastructure pin. Docker distribution v2 child manifests are checked as raw digest-bound bytes, with no normalization. Image-declared volumes are rejected before staging because Docker can otherwise allocate anonymous volumes even when a Compose plan specifies no mounts.

| Gate | Result |
|---|---|
| Real workload execution | Compose and Restricted K3s both ran the digest-bound image. Compose reported network mode none, no mounts and no port bindings. K3s reported Ready on the exact manifest digest with no Service. |
| Resume and observation | A new registry process reverified the same fence and exact image. Compose restart preserved the isolated workload. Concurrent observation requests produced one running transition for the same target. |
| Withdrawal before activation | Revocation while both workloads were running denied current-fence inspection in 20.89 ms from invocation and 7.71 ms after acknowledgement. A delayed running observation could not advance the stale fence. The registry had zero active entries for the fixture. |
| Quarantine and cleanup | Both targets were recorded as quarantined. The operator removed the exact Compose workload and Kubernetes Deployment, Pod and NetworkPolicy, then recorded terminal cleanup. This run exercised the manual operator path. |
| Open | Authenticated controller handoff, automatic reconciliation and cleanup, controller crash recovery, successful or failed activation and gateway publication remain open. The five-second active authorization gate was not exercised by this isolated fixture. |

The registry scratch runtime is 4,872,966 bytes. The Compose workload used 21.71 MiB cgroup memory and sampled 0.14% CPU. The sample is for the fixture workload. The revised registry image scan reported zero matches against the retained 2026-12-03 database. The registry lockfile and inherited infrastructure findings are unchanged. Production stays blocked. [Live evidence](../../docs/evidence/prd-0003/live-isolated/)

### Private controller handoff acceptance

The controller transport uses TLS and scope-bound, short-lived Ed25519 credentials. A current organization-scoped admission and a current exact execution fence are required for handoff. Missing or revoked keys, cross-organization proofs, stale fences and unavailable authority must fail closed. The handoff has no adapter, mutation or publication authority.

TLS PostgreSQL conformance verified the registry endpoint with both independently signed test proofs and the Rust controller client. Wrong audience, wrong organization, expired proofs, wrong or missing fences, and withdrawn key material were denied. A locked admission table returned 503 in 1.254 seconds. Withdrawal was observed within 17 ms from operator invocation in the fixture. That measured the private pending-intent handoff. Active capability and gateway withdrawal remain open.

The client obtains current state over HTTPS without cross-service SQL. It pins its CA and rejects redirects and proxies. The authenticated handoff remains read-only. A durable executor must still consume current authorization, verify workload identity and readiness, recover interrupted work and submit authenticated observations. Live Compose/Kubernetes automated lifecycle and active routing remain unverified. [Contract](../../contracts/registry/handoff.openapi.yaml) · [Evidence](../../docs/evidence/prd-0003/handoff/)

The AMD64 scratch images measured 6,101,539 bytes for the registry and 1,773,796 bytes for the controller. Twenty local registry validation launches measured a 5.96 ms median. The fixture retained separate runtime and Cargo SBOMs and Grype reports for both components. The retained 2026-12-03 advisory snapshot identified zero matches. Production release remains blocked.

Reproduce using the existing isolated PostgreSQL fixture with the registry database provisioned, both exact scratch executables extracted to `/app`, and the fixture certificate and key mounted under `/run/fp`. Run the registry conformance fixture with `FP_TEST_CATALOG=1` plus `FP_TEST_HANDOFF=1` and `FP_TEST_HANDOFF_CLIENT=1`. The test applies an isolated PostgreSQL table lock to exercise the fail-closed deadline.

Both handoff executables are statically linked and both cross-built for ARM64. The full TLS handoff suite passed under QEMU, including the Rust client, 1.259-second unavailable-authority rejection and 230 ms controller-key withdrawal. Those measurements describe the fixture only. Native ARM64 qualification remains open.

### Live automatic isolated execution

The privileged controller consumes the signed candidate's resource limits and
exact child image digest through the private Registry handoff. It rechecks
current authority before runtime mutations and before returning submission.
The Compose management agent uses a local Docker socket. The Kubernetes
controller uses an in-cluster service account with namespace-limited RBAC and a
validating admission policy in addition to Restricted Pod Security Admission.

| Requirement | Verification |
|---|---|
| Real automatic isolated launch | Passed on AMD64 with Compose infrastructure and the dedicated Docker agent, and on a disposable K3s node. Both ran the exact signed OCI child. Docker inspected network mode none, no mounts and no port bindings. The Kubernetes fixture independently inspected the Ready pod's image digest and confirmed no workload Service. |
| Recovery and concurrency | Compose concurrent reconciles reused one container. A new controller after SIGKILL found that container, and a stopped workload converged on retry. A fresh K3s controller pod reused the same Deployment UID. Crash injection between individual external mutations remains outstanding. |
| Withdrawal and authority outage | Pausing the Registry failed closed and removed the Compose workload. A fresh check after recovery allowed recreation. With both workloads running, approval withdrawal invalidated pending inspection in 18.81 ms from operator invocation and 8.29 ms after acknowledgement. Both actuators removed the fenced workloads. The Kubernetes deny policy stays in force during deletion. This is pending-fence timing. Active route and capability revocation remain open. |
| Kubernetes privilege restrictions | The controller service account could create Deployments in its target namespace. The admission policy rejected an arbitrary unpinned Deployment, and RBAC denied secret reads. |
| Activation, gateway and product lifecycle | Open. The fixture checked zero active entries after withdrawal. Workload-issued identity and readiness evidence, authenticated durable observation, automatic activation and routing, upgraded workload rollback, data retention/purge and integrated five-second route withdrawal still need implementation and conformance. |

The live Compose fixture sampled Registry memory at 1.461 MiB and CPU at
0.55%, the watching controller at 928 KiB and 0.57%, and the test workload at
23.38 MiB and 0.13%. These are individual container samples during the fixture.
AMD64 scratch images measured 6,115,803 bytes for Registry and 1,849,933 bytes
for the controller. Both binaries cross-built for ARM64 and the TLS handoff
and renderer suites passed under QEMU. Native ARM64 and live ARM64 actuator
qualification remain open.

Build both images under tag `prd0003-executor` using their component
Dockerfiles. Supply the staged OCI fixture blob directory and exact child
reference file with `FP_LIVE_BLOBS` and `FP_LIVE_IMAGE_FILE`, then run
`FP_TEST_K3S=1 bash components/deployment-controller/tests/live_automatic_compose.sh`.
Use the same pinned TLS fixture and flags from the handoff checkpoint to
reproduce registry conformance. The tests used a development advisory database
dated 2026-12-03 and reported zero matches for the component runtime and Cargo
inventories. [Commands, logs and inventories](../../docs/evidence/prd-0003/executor/).

### Authenticated submission persistence

Handoff contract 1.2 adds a target-scoped submission proof. The Registry
locks current organization and trust state and rechecks key admission when
recording a submission. The runtime role cannot update observation rows
directly. Concurrent reports persist one row and one attributed journal entry.
The contract separates a submitted workload plan from runtime readiness and
activation.

The live AMD64 Compose and K3s fixtures persisted exactly one submission per
adapter across restarts and replays, and no active catalog entry. The TLS
regression denied inspection proofs used for submission, cross-adapter scope,
foreign fences, terminal replays and previously valid proofs after signer
withdrawal. Approval withdrawal during live isolated operation denied the
pending fence 8.70 ms after the registry acknowledged the operator's request.
Both runtimes removed the isolated workload. These measurements cover the
pending fence, with active authorization verification still outstanding.

The fixture sampled Registry at 1.645 MiB and 0.48% CPU and the watching
controller at 676 KiB and 0.50% CPU. Both AMD64 binaries remain static in
scratch. The rebuilt image sizes were 6,128,078 and 1,854,999 bytes respectively.
No scanned runtime matches appeared in the retained advisory database. The
lockfiles and existing security gates are unchanged. [Submission evidence](../../docs/evidence/prd-0003/submission/).

### Adapter terminal-state enforcement

Handoff 1.3 checks each target's terminal observation before mutation, using a
proof scoped to that target. On a live Compose workload, quarantine removed the
container and prevented recreation on two reconciles while the approval and
fence remained current. The independently isolated K3s Deployment stayed Ready
until the operator withdrew approval. That withdrawal denied pending execution
in 17.63 ms from invocation and 8.17 ms after acknowledgement, and both target
cleanup checks passed. TLS conformance denied terminal and cross-adapter proofs.
This does not measure active gateway revocation. [Terminal-state evidence](../../docs/evidence/prd-0003/terminal/).

### Running workload observations

Live Compose and K3s accepted signed observations for the exact running
workloads. Compose checked Docker's actual runtime state. K3s confirmed the
observed Deployment generation, Pod-to-ReplicaSet-to-Deployment ownership and
the container's exact OCI digest before the controller reported running. A
controller without an eligible running workload records submission while it
waits. Replays across restarts produced one journal record per transition and
per target. The isolated workload had no published listener and the catalog
contained zero active entries. Application-level readiness, workload-issued
identity, activation, routing and active revocation remain open.

The first Compose reconcile, including controller process start and
container start, took 544 ms. Registry sampled 1.453 MiB and 0.47% CPU, the
watching controller 944 KiB and 0.42% CPU, and the fixture workload 19.23 MiB
and 0.40% CPU. Both AMD64 scratch runtime scans showed zero matches against
the retained database. The TLS suite passed on AMD64 and emulated ARM64.
[Runtime observation evidence](../../docs/evidence/prd-0003/runtime-running/).

### Interrupted execution and terminal cleanup

The Compose interruption test held the Registry journal table lock and killed
the controller after Docker started the workload and before an observation
committed. A new controller found the exact same container and recorded the
operation. K3s verified independent controller runs against the same
Deployment UID. Both adapters removed workloads after terminal withdrawal and
recorded cleanup once after confirming absence. K3s retained the deny policy
during foreground deletion. The controller distinguished authority outage,
which allowed recovery after a fresh approval check, from terminal withdrawal.

The tested pending fence denied in 68.41 ms from operator invocation and
29.93 ms after Registry acknowledgement. The 340 ms Compose reconcile
measurement includes controller startup and an existing recovered workload.
Registry sampled 1.473 MiB and 0.44% CPU, the watching controller 936 KiB and
0.56% CPU, and the fixture workload 18.16 MiB and 0.17% CPU. The TLS regression
passed on AMD64 and emulated ARM64. The K3s test waits for both node readiness
and completion of the CoreDNS rollout. [Cleanup and interruption evidence](../../docs/evidence/prd-0003/runtime-cleanup/).

### Signed logical route plans

New pending intents seal route declarations from the validated signed
candidate after intersecting them with the approved organization grants.
The planned destination is a scoped logical service ID. The AMD64 and
emulated ARM64 TLS fixtures verified implicit HEAD, optional route omission
and unchanged approval/fence replay. These are pending plans. Publication
requires dynamic gateway integration and an authenticated activation.
[Route plan evidence](../../docs/evidence/prd-0003/routing-plan/).

A second live interruption test held the Registry journal lock in K3s and
sent SIGKILL to the fixture controller container after Deployment creation.
The interrupted operation wrote no Kubernetes observation. A fresh controller
adopted the same Deployment UID and the suite confirmed its exact running
image, withdrawal and durable cleanup. The same run repeated Compose
interruption at the Docker start checkpoint. [Live crash evidence](../../docs/evidence/prd-0003/routing-plan/amd64-live.txt).

### Execution-bound workload readiness proofs

Adapter-scoped handoff binds each expected workload identity to the
organization, request, fence, adapter, signed candidate, service and exact
OCI image. The controller verifies a short-lived challenged workload proof
against Identity's authoritative key state and checks the current Registry
fence and controller key again before returning acceptance. The TLS
fixture used a synthetic, independently provisioned workload signing key.

AMD64 and emulated ARM64 passed exact binding, cross-adapter denial,
single-use replay protection and workload key withdrawal. The race test
blocked proof consumption in Identity, withdrew the controller key, then
confirmed the controller denied when it rechecked Registry. The final AMD64
images also passed live isolated lifecycle regression in Compose and K3s.
The structural suite again verified eligibility of the 15 registry vectors.
It does not constitute semantic admission evidence for all 15.

The live sample measured Registry at 1.449 MiB and 0.43% CPU, the watching
controller at 928 KiB and 0.60% CPU, and the fixture workload at 17.48 MiB
and 0.56% CPU. The Compose reconcile including controller startup took
534 ms. The three AMD64 binaries remain static in scratch. The runtime
scans reported zero matches against the retained advisory snapshot.
[Evidence](../../docs/evidence/prd-0003/workload-readiness/).

| Remaining integration gate | Status |
|---|---|
| Deployed application readiness | The proof path passed with synthetic keys. Provisioning credentials into a connected workload, checking its actual readiness and evaluating eligibility at activation remain open. |
| Capability activation and gateway | The Registry seals pending logical routes and stores runtime observations. Active capability publication, authenticated proxy routing and active grant and route withdrawal under the five-second requirement remain open. |
| Full lifecycle policy | Integrated upgrade, uninstall data retention, separately authorized purge, external provider activation and cross-authority recovery remain open. |
| Release qualification | Production remains blocked by existing infrastructure and platform obligations. Native ARM64 remains separately tracked. |

### Catalog activation

The activation command verifies a fresh challenge proof for every expected
workload. The Registry requires a separately admitted activator and
transactionally checks a running observation, exact artifact and grant
approval, trust and organization generations, and current capability
bindings. Its catalog view checks current approval, trust, running state
and the activator's key before making a capability candidate eligible.

The AMD64 and emulated ARM64 TLS suites used synthetic workload signers
and a fixture running observation. They rejected an incomplete proof set,
activation before running and use of an ordinary execution key. The
authorized operation replay produced one activation journal entry. The
scoped activator-key withdrawal removed catalog eligibility in 20.47 ms
after acknowledgement on AMD64 and 22.87 ms under emulation. Live
application readiness and gateway forwarding remain separate gates.
[Activation evidence](../../docs/evidence/prd-0003/activation/).

### Active logical route lookup

A separately admitted gateway key resolves an approved method and canonical
path against the current primary catalog. The response binds the logical
destination to the exact activated candidate, workload identity and OCI
image. Both architecture fixtures verified pending-route denial, scoped
gateway authentication, implicit HEAD, optional-route omission, rejection
of ambiguous paths and withdrawal of route eligibility.

On AMD64 the fixture denied the logical lookup 126.41 ms after revocation
acknowledgement, with 136.22 ms from operator invocation. Under ARM64
emulation those measurements were 81.63 ms and 200.50 ms respectively. The
locked-authority cases failed closed in 1.254 and 1.259 seconds. These
are Registry lookup measurements. The public ingress and in-flight request
revocation requirements remain open. [Route verification](../../docs/evidence/prd-0003/route-bound/).

### Integration disposition

| Gate | Current evidence |
|---|---|
| Authenticated deployment and durable reconciliation | Verified for live isolated AMD64 Compose and K3s, including interruption between runtime creation and journal commit, exact workload recovery, concurrent replay and terminal cleanup. The administrator-operated manual route remains available. |
| Workload identity, readiness and activation | Execution-bound proof and catalog activation conformance passed with synthetic workload keys. Live credential provisioning and application readiness on the private service fabric remain open. |
| Gateway and active authorization | Destination-bound logical lookup and its withdrawal passed. Actual user-facing gateway forwarding, stream revocation, scoped egress and cross-authority active-path conformance remain open. |
| Remaining lifecycle | Independent upgrade and rollback, uninstall retention, separately authorized purge, full provider activation and full semantic-vector enforcement remain open. |
| Controlled development integration | Pending the remaining implementation and live integration criteria. |
| Production release | Blocked. Existing infrastructure vulnerability obligations and native ARM64 qualification remain tracked. |

### Connected workload and gateway acceptance

| Criterion | Evidence and disposition |
|---|---|
| Scoped connected execution | Live AMD64 Compose and disposable Restricted K3s ran the exact OCI workload with four read-only credential entries and no published application port. Docker attached an internal bridge. K3s assigned only a ClusterIP. Authority loss and withdrawal exercised cleanup. The credential entries were synthetic and the mounted workload had no readiness handler. |
| Authenticated application readiness | The gateway passed an mTLS challenge and authoritative Identity key-admission check before serving a synthetic SSE application. The connected activator derives trusted private names and signed ports and reuses the manual activation proof path. The same signed test application passed challenged readiness and Registry activation on Compose and K3s. Authenticated lookup returned the exact deployed digest after activation. Integrated ingress forwarding has separate evidence in the table below. |
| Active authorization withdrawal | The AMD64 TLS fixture stopped concurrent responses on two gateway processes after session, entitlement and workload-key withdrawal. Publisher and approval withdrawal also passed with two concurrent streams. Blocked Authorization and Registry caused fail-closed termination. The fixture records the exact PostgreSQL commit timestamp, acknowledgement and operator invocation. The integrated single-gateway cases are recorded below. |
| Stateless upgrade and rollback | The Registry verifies signed compatible upgrades and requires fresh approval of previously activated digests for rollback. Replacement requires durable cleanup observations, a new fence and fresh authorization. PostgreSQL fixture checks use synthetic runtime state. Live upgrades, stateful recovery and rollback remain open. |
| Uninstallation, retention and purge | Live withdrawal and cleanup removed runtime resources on both targets. An independent PostgreSQL fixture record survived both runtime cleanups. The uninstall state machine, production retention handling and separately authorized purge remain open. |
| Integration and release | Controlled development integration remains pending. Production remains blocked. |

See the [connected lifecycle evidence](../../docs/evidence/prd-0003/connected-lifecycle/).

### Integrated lifecycle verification

| Gate | Result |
|---|---|
| Live authenticated ingress and active revocation | Compose denied new access and terminated the active stream 915.2 ms after the Authorization commit. K3s completed the same checks in 1911.1 ms. These single-gateway deployment cases complement the earlier two-replica authority-withdrawal fixture. |
| Retained uninstall and reinstallation | Registry denies uninstall while approval is present, records a durable pending operation, and checks fenced cleanup before completing. Compose and K3s verified cleanup, replay, fresh fenced execution and preservation of an independent fixture database record. The Registry fixture also passed concurrent request replay and reapproval denial while cleanup is pending. |
| Signed upgrade and rollback | Both live AMD64 targets executed and activated a distinct signed upgrade digest and the prior rollback digest. The old route was withdrawn, the predecessor was cleaned, and a fresh proof gated each activation. This covers stateless releases. |
| Confirmed destructive purge | Passed on AMD64 Compose and K3s for the owner-managed PostgreSQL collection. An exact, single-use confirmation and a separate owner grant were required. The fixture rejected stale, altered and replayed confirmation, an unauthorized caller, a foreign scope and an active hold. Recovered signed completion after receipt loss and concurrent retries. Verified deletion, preserved unrelated data and reinstalled into a fresh scope. |

See the [integrated evidence](../../docs/evidence/prd-0003/integrated-lifecycle/).


### Integration recommendation

Ready for controlled development integration review on the verified AMD64
paths. The purge operator flow leaves Registry, Gateway and the deployment
controller without application database credentials. Other storage
implementations must qualify their own owner-maintenance operation before
advertising purge support. The evidence covers active-storage deletion and
does not establish backup expiry or physical erasure. Production, native
ARM64 and existing upstream security obligations remain tracked.

[Live purge evidence and reproduction](../../docs/evidence/prd-0003/purge/)

### Owner integration disposition

The owner approved `ba5a24f` for controlled development integration. This
accepts the recorded lifecycle, ingress, revocation and purge fixtures.
Purge qualification applies to the tested PostgreSQL data owner. Other
storage owners require their own deletion conformance. Active-storage
deletion establishes neither backup expiry nor physical erasure. The signed
upgrade and rollback cases cover stateless releases. Stateful and destructive
migration recovery, native ARM64 and production security qualification
remain outstanding. Production release remains blocked.
