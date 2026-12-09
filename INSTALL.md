# Installing and operating FuzzyPeanut (development preview)

> **Read this first.** FuzzyPeanut has no production installer. This guide documents the **private development deployment**: the only installation of the whole workspace that has been run and verified. It is meant for developers and evaluators who are comfortable with Docker and a shell. Production release is blocked.
>
> Keep everything on loopback, keep all data synthetic, and do not connect real email accounts.

A fresh checkout can bootstrap the platform. The public preview does not include the conformance image or a reproducible seven-application deployment. See [application limitations](#8-install-and-activate-applications) before building.

A guided installation for households, a supported Helm release for operators and an offline appliance image are [roadmap](ROADMAP.md) items. Their commands do not exist yet.

## Contents

1. [Qualified environments](#1-qualified-environments)
2. [Prerequisites](#2-prerequisites)
3. [Get the source](#3-get-the-source)
4. [Bootstrap the platform](#4-bootstrap-the-platform)
5. [Trust the development certificate](#5-trust-the-development-certificate)
6. [Enroll the first administrator](#6-enroll-the-first-administrator)
7. [The two Shells](#7-the-two-shells)
8. [Install and activate applications](#8-install-and-activate-applications)
9. [Accounts, organizations and permissions](#9-accounts-organizations-and-permissions)
10. [Storage](#10-storage)
11. [Mail accounts](#11-mail-accounts)
12. [Start, stop, status and update](#12-start-stop-status-and-update)
13. [Health checks](#13-health-checks)
14. [Backup and restoration](#14-backup-and-restoration)
15. [Troubleshooting](#15-troubleshooting)
16. [Safe removal and data retention](#16-safe-removal-and-data-retention)
17. [Kubernetes and Helm (development)](#17-kubernetes-and-helm-development)
18. [Development versus future production installation](#18-development-versus-future-production-installation)

## 1. Qualified environments

| Environment | Status |
| --- | --- |
| Linux AMD64, Docker Engine and Compose plugin, loopback only | Verified for the private development workspace and for every application's isolated qualification |
| K3s with Restricted Pod Security and Helm, in disposable containers | Verified for infrastructure, Shell, application lifecycle and per-application qualification. No public whole-workspace chart. |
| ARM64 | Some components were built and tested under emulation only. Not qualified. |
| macOS, Windows, Docker Desktop, rootless Docker, Podman | Not tested |
| Exposure beyond loopback, public DNS, real certificates | Not supported in this preview |

## 2. Prerequisites

- A Linux AMD64 machine with [Docker Engine and the Docker Compose plugin](https://docs.docker.com/engine/install/). The fresh Ubuntu 24.04 evaluation used Engine 29.10.1 and Compose 5.8.1. Development app scripts require a local image store that retains repository digests, such as Docker’s containerd image store. Docker daemon access is root-equivalent.
- `bash`, `git`, `curl`, `jq`, `sha256sum`, `gzip` and `stat` on the host. Everything else, including compilers, Python, Node and PostgreSQL tools, runs in containers.
- Network access to pull the pinned base images and build dependencies the first time.
- Enough disk for the Rust and Node build images and the persistent volumes. The [fresh-host evaluation](https://github.com/fuzzypeanut/fuzzypeanut/issues/12) measured platform bootstrap at 24 minutes 46 seconds, 1.7 GB peak system memory and about 10.5 GB of build cache on an 8 GB, four-vCPU host. This was a source build of the platform only. It gives no full-suite or 4 GiB runtime measurement.

> **Security note.** The development deployment controller is given access to the Docker socket so that it can start and stop signed application containers. No web service or activation worker receives the socket. Run this only on a machine you control.

## 3. Get the source

```bash
git clone https://github.com/fuzzypeanut/fuzzypeanut.git
cd fuzzypeanut
```

Run every command below from the repository root. Use a dedicated checkout of `main` for a deployment you want to keep, separate from any checkout you develop in.

### Choose the private directory

Generated certificates, keys, passwords, credentials, staged packages and backups live in a private directory. By default this is `components/deploy/.secrets/owner-dev` inside the checkout, which Git ignores. To keep it outside the repository, set an **absolute** path and use the same value for every command:

```bash
export FP_OWNER_DEV_SECRETS_DIR="$HOME/.local/share/fuzzypeanut-dev"   # example; any absolute path
```

Keep this directory private (the scripts create files with `umask 077`), off shared folders, and out of Git.

## 4. Bootstrap the platform

```bash
bash components/deploy/owner-dev.sh bootstrap
```

`bootstrap` does the following, once:

1. Builds the platform images: Identity, fp-auth, Authorization, Audit, Gateway, Registry, deployment controller and Shell.
2. Generates a local development certificate authority, server certificates, database credentials and workload keys in the private directory.
3. Starts PostgreSQL and provisions a separate database, migration role and runtime role for each service, then runs migrations.
4. Admits the workload keys, enables the native credential provider, creates the first account, and writes a one-time `credentials/enrollment-invitation`.
5. Starts both Shells, the authorities and the deployment controller under Compose project `fuzzypeanut-owner-dev`.

It refuses to run a second time on the same private directory. On a fresh cloud image, wait for cloud-init to finish if the package manager is locked. For a remote source build, use a persistent terminal session so a connection drop does not interrupt it.

## 5. Trust the development certificate

Both Shells use certificates issued by the local development CA.

1. Import **only** `development-ca.crt` from the private directory as a trusted *website* authority. Prefer a dedicated browser profile for development.
   - **Firefox:** Settings, Privacy & Security, Certificates, View Certificates, Authorities, Import.
   - **Chromium:** Settings, Privacy and security, Security, Manage certificates, Authorities.
2. Never import or copy the CA **private key**. It stays in the private directory.
3. Browsers normally resolve `*.localhost` to loopback. If yours does not, add this line to the hosts file:

   ```
   127.0.0.1 fp-app.localhost fp-admin.localhost
   ```

Development server certificates are valid for 90 days. Reissue them under the same local CA before they expire.

## 6. Enroll the first administrator

1. Open the Administrative Shell at **https://fp-admin.localhost:18444**.
2. Choose **Use an enrollment invitation** and enter the code from `credentials/enrollment-invitation` in the private directory. The invitation expires after one hour.
3. Choose your password.
4. **Authenticator setup.** Scan the QR code with an authenticator app that supports TOTP, or enter the manual setup key, then confirm with a current code.
5. Save the **recovery codes** somewhere safe and offline. Each code works once.
6. Sign in.

Successful enrollment makes this account an installation administrator. Later, under **Account**, you can change the password, replace recovery codes, and add or remove passkeys.

Both Shells share one replay-protected authenticator. When signing in to the second Shell, wait for the **next** code rather than reusing the one you just entered.

## 7. The two Shells

| Shell | URL | Purpose |
| --- | --- | --- |
| Application Shell | https://fp-app.localhost:18443 | The workspace: Contacts, Calendar, Mail, Documents, Spreadsheets, Presentations and Files |
| Administrative Shell | https://fp-admin.localhost:18444 | Accounts, organizations, members, groups, application access, package admission and plugin administration. It never runs application code. |

For a remote development machine, keep the loopback bindings and forward both ports from your workstation:

```sh
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:18443:127.0.0.1:18443 \
    -L 127.0.0.1:18444:127.0.0.1:18444 user@server
```

Copy only `development-ca.crt` to the workstation and trust it there as in [step 5](#5-trust-the-development-certificate). Open the same Shell URLs from that workstation. The enrollment clock starts during bootstrap. Have the browser ready when bootstrap completes.

Both listeners bind to `127.0.0.1` only. PostgreSQL, the authorities, the Registry and application workloads publish no host ports.

## 8. Install and activate applications

Applications are signed packages. Installing one means:

1. Staging its package in the Registry.
2. Approving it for an organization.
3. Recording an install intent.
4. Letting the deployment controller start it under a fenced identity.
5. Activating its routes.

The Administrative Shell exposes package admission and plugin installation screens. The development deployment drives the same steps through operator commands.

**Existing development operator procedures**

These commands require artifacts and state from the private qualification setup. The [missing conformance fixture](https://github.com/fuzzypeanut/fuzzypeanut/issues/9) and [missing public application install procedure](https://github.com/fuzzypeanut/fuzzypeanut/issues/10) block fresh public application installation.

| Command | What it does | Preconditions |
| --- | --- | --- |
| `owner-dev.sh conformance` | Installs the signed platform conformance fixture used by the lifecycle tests | Bootstrapped. Requires the locally built `fuzzypeanut/prd0003-app-readiness:ingress` test image. |
| `owner-dev.sh contacts` | Signs, installs and activates Contacts in the `owner-contacts` organization | Bootstrap, conformance and both [local Contacts builds](components/contacts-starter/README.md) |
| `owner-dev.sh mail` | Builds, signs, installs and activates Mail with the synthetic test mail service | `bootstrap` and `conformance` completed |
| `owner-dev.sh files [VERSION]` | Signs and installs Files with private development object storage, then reactivates the whole unified workspace at one Registry generation | All six other unified applications already installed |
| `owner-dev.sh files-resume STAMP` | Completes an interrupted Files rollout from its recorded state | An interrupted `files` run |
| `owner-dev.sh contacts-refresh VERSION` | Replaces Contacts with a newly signed release, keeping its data | Contacts installed |

**What is not scripted yet.** The native Calendar, Documents, Spreadsheets and Presentations installations in the unified workspace were performed through the signed operator procedures recorded in their verification documents ([Calendar](docs/verification-calendar.md), [Documents](docs/verification-documents.md), [Spreadsheets](docs/verification-spreadsheets.md), [Presentations](docs/verification-presentations.md)). Reproducing the complete seven-application workspace from an empty installation is therefore a manual developer exercise today. A one-command installation of the complete suite is a high-priority requirement ([PRD](prds/installation-complete-suite.md)).

**Order of installation.** Install Documents, Spreadsheets and Presentations before Files, and Files before Mail. The Registry binds optional capabilities only when the consumer is installed, so an application installed before its provider does not offer the related features, such as Office items in Files or attachments from Files in Mail, until it is reinstalled. The current seven-application rollout followed this order ([record](docs/evidence/native-interoperability-integration/README.md)).

Before replacing any signed workload, read "Before replacing a signed workload" in [components/deploy/owner-dev.md](components/deploy/owner-dev.md). It explains the retained-data lifecycle and why every application in an organization is reactivated at one final Registry generation.

## 9. Accounts, organizations and permissions

Use the Administrative Shell:

- **Accounts.** Create an account and issue a one-hour enrollment invitation. The person enrolls themselves exactly as in [step 6](#6-enroll-the-first-administrator). Administrators can look up accounts and manage administrator status, which requires reauthentication.
- **Organizations.** Set the display name and authentication policy, and add or remove members. Adding a member grants no permissions.
- **Groups.** Create groups and manage membership. Applications check current membership on each request.
- **Application access.** Assign application roles and resource entitlements per organization.

Sharing inside an application, such as sharing a calendar, folder, document or mailbox, is done in that application. Group sharing works only for groups the operator has admitted for that application. In the development deployment these are `files-review`, `mail-review`, `sheets-review`, `presentations-review`, `documents-review` and `calendar-review`, and they start with no members.

## 10. Storage

- **Databases.** One PostgreSQL instance on a persistent named volume, with a separate database and roles for each service and application. Data survives `stop`, `start` and `update`.
- **Files content.** Stored in a private S3-compatible development provider (VersityGW) in Compose project `fuzzypeanut-owner-dev-storage`, on volume `fuzzypeanut-owner-dev-storage_data`. It has no host ports, and browsers never receive its credentials.

```bash
bash components/deploy/owner-dev.sh files-storage                       # (re)start the provider and refresh its egress approval
bash components/deploy/owner-dev.sh files-quota show owner-contacts      # list quota overrides
bash components/deploy/owner-dev.sh files-quota set owner-contacts <account ID> <bytes>|default
```

The default quota is 10 GiB per member.

## 11. Mail accounts

FuzzyPeanut Mail is currently a **client** for existing IMAP and SMTP providers. Integrated mail hosting for your own domain is a planned option ([PRD](prds/integrated-mail-hosting.md)), not part of this preview.

In the development deployment, Mail can reach **only** a disposable synthetic test mail service (`fuzzypeanut-owner-dev-mailtest`). That service keeps messages in memory and accepts mail only for `owner@example.test`, `alice@example.test` and `bob@example.test`. Their generated passwords are in `mailtest/accounts.json` in the private directory.

1. In Mail, choose **Connect a mailbox**, enter one of those addresses and its password, choose **Test connection**, then **Connect**.
2. Optionally deliver sample messages with `bash components/deploy/owner-dev.sh mail-seed`.
3. `bash components/deploy/owner-dev.sh mail-test` restarts the test service. Restarting it empties every mailbox.

Connecting real providers requires operator approval of outbound destinations and, for most public providers, OAuth support. That support is not yet implemented. **Do not connect real email accounts to this preview.**

## 12. Start, stop, status and update

```bash
bash components/deploy/owner-dev.sh start     # platform services, then each installed application workload
bash components/deploy/owner-dev.sh stop      # application workloads, then platform services; data is kept
bash components/deploy/owner-dev.sh status    # Compose service status
bash components/deploy/owner-dev.sh logs app admin identity fp-auth authorization audit registry controller
bash components/deploy/owner-dev.sh update    # rebuild platform images from this checkout, back up, migrate, restart
```

`update` does the following:

1. Rebuilds the platform images from the current checkout.
2. Stops the platform services.
3. Writes a full PostgreSQL dump to `backups/` in the private directory.
4. Runs every platform migration.
5. Starts everything again.

Review migration compatibility before you run it. Signed applications keep running their own staged releases. Replacing an application release is a separate signed operation (see [section 8](#8-install-and-activate-applications)).

## 13. Health checks

```bash
bash components/deploy/owner-dev.sh health
```

This shows Compose status and makes TLS-verified requests to both Shells' authentication endpoints, using the development CA. Both must return JSON. To check an application, sign in and open it from the workspace navigation, and use `status` and `logs` for the platform services.

## 14. Backup and restoration

| What | How | Restore status |
| --- | --- | --- |
| All databases | `update` writes a `pg_dumpall` to `backups/postgres-<time>.sql`. Every `files` rollout also writes a compressed dump and a private-configuration archive to `backups/files-integration-<stamp>/`. | Restoring a full-cluster dump has **not** been qualified. |
| Files (metadata and content) | The paired procedure in "Back up and restore Files" in [components/deploy/owner-dev.md](components/deploy/owner-dev.md) | Documented step by step |
| Private directory | Copy it while the installation is stopped. It holds the CA, keys, credentials and operator configuration that no backup can recreate. | Required for any restore |

Keep backups and the private directory off shared folders and out of Git, because they contain credentials. Whole-installation backup and recovery is a production-qualification obligation that is still open.

## 15. Troubleshooting

| Symptom | Check |
| --- | --- |
| Browser certificate warning | Confirm `development-ca.crt` is imported as a website authority in the browser profile you are using, and that the server certificate has not expired. |
| `fp-app.localhost` does not resolve | Add the hosts-file entry from [section 5](#5-trust-the-development-certificate). |
| Authenticator code rejected | Wait for the next code. Each code is accepted once across both Shells. Check that the machine clock is accurate. |
| Enrollment invitation rejected | Invitations expire after one hour. An enrolled administrator can issue a new one under **Accounts**. If the first invitation expired before any administrator enrolled, run `bash components/deploy/owner-dev.sh renew-enrollment`. Identity refuses to replace a still-active invitation or create a second bootstrap administrator. |
| An application is missing from navigation | Run `owner-dev.sh status` and `logs registry controller`. Withdrawn approvals, failed workloads or a changed Registry generation remove the route. |
| `bootstrap` says already bootstrapped | It runs once per private directory. Use `start`. |
| A command reports missing PostgreSQL configuration | Restore the private directory's `postgres-config/` files from your backup. |
| A Files rollout stopped part-way | Run `owner-dev.sh files-resume STAMP` with the stamp of its `backups/files-integration-STAMP` directory. |
| Mail has no messages after a restart | The synthetic mail service is in memory. Reseed with `mail-seed`. |

## 16. Safe removal and data retention

`stop` keeps every container, volume and file. To remove the deployment:

1. `bash components/deploy/owner-dev.sh stop`
2. Back up anything you want to keep ([section 14](#14-backup-and-restoration)).
3. Remove the platform containers but **keep** the data volumes:

   ```bash
   docker compose -p fuzzypeanut-owner-dev -f components/deploy/compose.yaml -f components/deploy/owner-dev.compose.yaml down
   ```

4. List the remaining resources before deleting anything. Delete only resources whose names or labels belong to this deployment, never unrelated containers or volumes.

   ```bash
   docker ps -a --filter label=fuzzypeanut.io/execution    # application workloads started by the controller
   docker volume ls --filter name=fuzzypeanut-owner-dev    # databases and Files content
   ```

Deleting the volumes or the private directory permanently destroys accounts, data and keys. Within the platform, uninstalling an application keeps its data by default ("retained uninstall"). Purging retained data is a separate, explicitly confirmed administrative operation.

## 17. Kubernetes and Helm (development)

The repository contains Helm charts under [components/deploy/helm](components/deploy/helm):

- `fuzzypeanut`: PostgreSQL, RabbitMQ, the Valkey cache (Redis protocol) and the OpenTelemetry collector.
- `shell`
- `identity-foundation`: a historical prototype.

Each application's signed release has been qualified in disposable K3s clusters with the Restricted Pod Security Standard. Those runs used the test harnesses in each component's `tests/` directory. Their exact commands are in the verification documents linked from [STATUS.md](STATUS.md).

There is **no supported Helm installation of the complete workspace yet.** The requirements for the infrastructure chart (namespace, Pod Security, NetworkPolicy-enforcing CNI, StorageClass and Secrets) are in [components/deploy/README.md](components/deploy/README.md).

## 18. Development versus future production installation

| | Development deployment (today) | Production installation (future) |
| --- | --- | --- |
| Audience | Developers and evaluators | Households, organizations, operators |
| Install | Scripted bootstrap plus manual signed operator procedures | Guided installer, supported Helm release, appliance image |
| Certificates | Local development CA, loopback only | Real certificates and DNS |
| Publisher identity | Development fixture key under `org.example` | Release signing keys and published trust roots |
| Mail | Synthetic in-memory test service only | Approved real providers |
| Backup | Partial, documented per component | Qualified whole-installation backup and recovery |
| Status | Functional preview | Blocked pending security, accessibility, recovery and release qualification |
