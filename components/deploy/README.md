# Deployment bootstrap 0.1.0

This component runs private PostgreSQL, RabbitMQ, an ephemeral Valkey cache (Redis protocol) and an OTLP collector with a Prometheus-compatible HTTPS endpoint. The database and broker have durable volumes. Product ingress, identity, platform services, application deployments and shared-service implementation belong to subsequent PRDs.

## Operator inputs

Provide a workload-specific TLS key, certificate and CA chain for each endpoint. Server certificate SANs must cover the service DNS name clients use. RabbitMQ, Redis and collector TLS require approved client certificates. PostgreSQL uses server TLS and distinct SCRAM credentials. Deliver client credentials only to their consuming workloads. Keep root signing keys outside deployment and test rotation with coordinated client trust updates. Restart affected services after replacing their mounted inputs. Never use the verification fixture CA or credentials in a deployment.

| Workload | Required files | Access |
|---|---|---|
| postgres | tls.crt, tls.key, admin-password | Operator bootstrap role only. Use service-scoped runtime and migration roles for workloads. |
| rabbitmq | tls.crt, tls.key, ca.crt, definitions.json | Operator-provisioned password hashes and vhost permissions. Avoid broad regexes or default guest privileges. Definitions bootstrap a fresh broker. Use supported broker commands to withdraw old users and permissions on an existing broker. |
| redis | tls.crt, tls.key, ca.crt, users.acl | The Redis-protocol cache, served by Valkey by default ([ADR 010](../../docs/cache-provider-adr.md)). Set default user off and approve specific key scopes and commands per principal. The cache is ephemeral. Redis or an external Redis-compatible service may replace it (`tests/compose.redis.yaml`, `tests/helm.redis.yaml`). |
| otel | tls.crt, tls.key, ca.crt | Private OTLP/gRPC on 4317 and HTTPS scrape on 9464. Configure your local Prometheus to trust the CA and use its client certificate. The current pipeline accepts metrics. |

## Compose

Place each service's inputs in a same-named directory under an absolute, operator-managed `FP_SECRETS_DIR` outside the repository. Restrict directory and private-key access to the UID/GID in Compose and the operator. Give PostgreSQL's key mode 0600 for uid 999, or root ownership and group 999 with mode 0640. Local bind mounts are limited to audited static configs and operator secrets. Containers run without added capabilities and ports are private. Docker bridge gateway mode is isolated on the four internal networks. Attach only explicitly approved clients to each network.

```sh
docker compose -p fuzzypeanut -f components/deploy/compose.yaml config --quiet
docker compose -p fuzzypeanut -f components/deploy/compose.yaml up -d --wait
```

## Helm

Use a dedicated namespace with Restricted Pod Security admission, a NetworkPolicy-enforcing CNI, appropriately scoped operator RBAC and a persistent StorageClass that honors fsGroup. Create a Secret per service using the names in values.yaml and the files above. Grant clients access by matching named workload labels; restrict label, pod and service account creation via operator RBAC and admission. Use the release-prefixed service names in client TLS configuration.

From an operator environment with containerized Helm and explicit kubeconfig, run `helm upgrade --install fp components/deploy/helm/fuzzypeanut --namespace fuzzypeanut --wait`. Inspect StatefulSets, effective NetworkPolicies and PVCs. Explicitly track volume retention and backups before upgrades or deletion. These infrastructure instances are single-replica. Multi-node database/broker designs and production disaster recovery need separate qualification.

## Database provisioning and migrations

The operator runs `sh /etc/fp/provision-db.sh SERVICE MIGRATOR_PASSWORD_FILE RUNTIME_PASSWORD_FILE` in a restricted administrative context. Provide PostgreSQL administrator connection credentials by protected file or temporary environment and run against the maintenance database. Use PGHOST plus PGSSLMODE=verify-full and PGSSLROOTCERT for a separate server. Supply distinct generated URL-safe credentials of at least 24 characters. The script creates `fp_SERVICE`, `fp_SERVICE_migration` and `fp_SERVICE_runtime`, removes PUBLIC access, gives the migration owner schema authority and grants default DML privileges to its runtime role. Serialize administrative provisioning and credential rotation. Rerunning does not rotate existing passwords. Rotate with PostgreSQL's supported password tooling and coordinate credential delivery.

Each deployable component owns migration files and runs them in a single operator-controlled migration job under its own migration role. Start the runtime only after its expected revision is ready. Run expand-compatible migrations before rolling code upgrades. For destructive migrations, require explicit maintenance approval, fresh backups and a recovery rehearsal. Stage a version bump of these infrastructure pins in a test installation before rolling it out.

## Verification

See the [PRD 0001 acceptance matrix](../../prds/Done/0001-deployment-bootstrap.md) for observed results and remaining gates. Keep verification installations isolated and run the scripts in disposable containers. Treat the fixture overlay and its generated credentials as test-specific inputs.

Review image selections and release blockers in the [image comparison](../../docs/deployment-images.md). The Trixie PostgreSQL image stays on PostgreSQL 18.7. For a pre-existing Bookworm database, take and rehearse a verified backup, compare collation versions and rebuild affected objects where PostgreSQL requires it before refreshing their collation metadata. The disposable upgrade smoke check does not qualify every locale or extension. Do not reuse production secrets in the test fixture generator.

ADR 011 keeps inference outside this bootstrap. Future optional fp_ai deployments use a separate reviewed Compose profile and Helm opt-in with scoped secret references and default-deny outbound policy. Independently qualify both targets with AI absent and with explicitly approved destinations. The foundation starts with no inference credentials, model downloads or external AI network requirements.

## PRD 0002 development deployment inputs

The [identity overlay](identity.compose.yaml) and [identity-foundation chart](helm/identity-foundation) define independently deployed private TLS services. Before starting them, provision identity, fp_auth, authorization and audit with separate runtime and migration roles. Run each Rust component's `migrate` command in a scoped operator job. Before switching traffic, run `workload-key admit ACTOR ISSUER PUBLIC_KEY` in the identity, authorization and audit operator jobs for each approved issuer/key pair accepted by that audience. Existing installations must seed these keys after applying the migration and before exposing the updated runtimes. Keep mounted public-key and scope configuration in place for signature verification. [Admission and withdrawal procedure](../../docs/security.md#authoritative-workload-key-admission) Mount component-specific runtime credentials, server certificates and approved trust/policy inputs as documented by that component. In Compose supply FP_IDENTITY_SECRETS_DIR with one directory per service and FP_BROWSER_ORIGIN with the approved HTTPS browser origin. For this overlay, set `FP_AUTH_IMAGE_REPOSITORY` to the approved standalone provider repository and `FP_AUTH_IMAGE_SHA256` to the 64 lowercase hexadecimal digits from its verified image digest. Use a controlled registry for development. The overlay consumes the selected artifact and does not verify a publisher signature itself. In Helm supply an approved digest per service, the browser origin and operator-created Secrets. Certificates must cover the service names used by clients. These foundation deployments have no Gateway. If you put one in front of fp_auth, add its public session key to the inputs of fp_auth as `gateway.pub`, and set `FP_GATEWAY_KEY_FILE=/run/fp/gateway.pub` in Compose or `services.fp-auth.gatewayKey: true` in Helm. Without the key fp_auth takes the Gateway for the only client: everybody then shares its 60 failed sign-ins in a minute and its part of the queue. Compose and Helm require platform ingress and workload policy qualification before deployment beyond an isolated lab.

The checked-in PRD 0002 Python overlay and identity Helm chart are historical prototype evidence at `7e46e7a`. ADR 012 directs a fresh Rust service implementation. Future Rust deployment artifacts must be qualified against the same topology, data ownership and admission controls. See the [checkpoint inventory](../../docs/prd-0002-checkpoint.md) and [installation blueprint](../../contracts/installation/v1.md).

ADR 015 requires one logical HTTPS ingress by default and no published internal listeners. Compose uses segmented private networks; Kubernetes uses ingress/authenticated workload paths and NetworkPolicies. Ordinary plugins add no published host port. External SMTP/IMAP require explicit authorization.

## PRD 0004 Shell packaging

The [Compose definition](shell.compose.yaml) and [Helm chart](helm/shell) run the digest-pinned Shell image as the existing unified Gateway. Configure the scoped configuration and key directory or Secret and the read-only verified frontend artifact destination. The Shell has no migration credential or socket. The [Shell deployment notes](../shell/README.md) describe the required authority credentials and the optional federation and audit peers.

For Compose, set `FP_SHELL_IMAGE_REPOSITORY` and the hexadecimal `FP_SHELL_IMAGE_DIGEST`. Attach the Shell only to administrator-managed ingress and private peer networks. The definition publishes no host ports. For Helm, supply the digest-pinned image, scoped runtime Secret and artifact claim. The chart exposes only a ClusterIP and denies ingress and egress until explicit policy rules are supplied. Allow the ingress workload and the necessary private authorities and DNS only. Qualify those rules with the production topology before deployment. The readiness probe verifies local static assets. Authority availability is verified on the applicable request paths.

Generic OIDC adapters are optional. Run [oidc.compose.yaml](oidc.compose.yaml) once per approved catalog profile as its own Compose project, or list the profiles in the suite chart's `oidcProviders`, which renders `oidc-<id>` with Secret `oidc-<id>-runtime` and an egress policy limited to the profile's approved addresses. Each adapter needs its own database and admitted Identity proof key, and a matching `federation.providers` entry in the Gateway configuration. The installer does not yet create these inputs or build the adapter image; import `fuzzypeanut-oidc-wrapper:<tag>` for Helm.

To enable administrative writes, deploy a second Shell release for the administrative hostname through the same installation ingress. Give it its own TLS and runtime Secret, and restrict its HTTP peers to the authorities required by the enabled administration functions. Use a distinct hostname for the application release, and connect each release to its corresponding host rule. The Administrative Shell reuses the same digest-pinned image and never serves plugin modules.
