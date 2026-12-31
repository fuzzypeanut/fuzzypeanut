# Installing and operating FuzzyPeanut (development preview)

> **Read this first.** FuzzyPeanut is a development preview. Production release is blocked. The installer described here installs the complete suite on one Linux machine with Docker Compose, either from a published development release or by building from source. It uses a local development certificate authority. Keep it on loopback or a trusted private network, keep data synthetic, and do not connect real email accounts.

One command installs the platform and all seven native applications: Contacts, Documents, Spreadsheets, Presentations, Files, Mail and Calendar. It then prints a one-time invitation for the first administrator.

From a published development release, with no clone and no build ([section 3](#3-install)):

```bash
curl -fsSL https://fuzzypeanut.github.io/fuzzypeanut/dev/install.sh | bash
```

From source, building every image on this machine:

```bash
git clone https://github.com/fuzzypeanut/fuzzypeanut.git
cd fuzzypeanut
bash tools/installer/suite.sh install
```

> **No release is published yet.** The release workflow cannot publish until the project's one-time GitHub setup and release keys exist ([PRD 0040](prds/Todo/0040-official-container-distribution.md), owner actions). Until then the `curl` line fails to download, and installing from source is the only way.

## Contents

1. [Qualified environments](#1-qualified-environments)
2. [Prerequisites](#2-prerequisites)
3. [Install](#3-install)
    - [Using an external identity provider](#using-an-external-identity-provider)
4. [Trust the development certificate](#4-trust-the-development-certificate)
5. [Enroll the first administrator](#5-enroll-the-first-administrator)
6. [The two Shells and remote access](#6-the-two-shells-and-remote-access)
    - [Clients that share one address](#clients-that-share-one-address)
7. [Accounts, organizations and permissions](#7-accounts-organizations-and-permissions)
8. [Storage and Mail](#8-storage-and-mail)
9. [Start, stop, status and health](#9-start-stop-status-and-health)
10. [Backup and restoration](#10-backup-and-restoration)
11. [Certificates and enrollment renewal](#11-certificates-and-enrollment-renewal)
    - [Recovering the first administrator](#recovering-the-first-administrator)
12. [Troubleshooting](#12-troubleshooting)
13. [Removal and data retention](#13-removal-and-data-retention)
    - [Removing one organization's data for good](#removing-one-organizations-data-for-good)
14. [Kubernetes and Helm](#14-kubernetes-and-helm)
15. [The private development deployment](#15-the-private-development-deployment)
16. [Development versus future production installation](#16-development-versus-future-production-installation)

## 1. Qualified environments

[The pre-1.0 pause](https://github.com/fuzzypeanut/fuzzypeanut/issues/246) limits new builds and qualification to Linux AMD64. Earlier ARM64 measurements describe earlier runs. Wait for native qualification to resume after stable 1.0 before deploying a new release on ARM64.

| Environment | Status |
| --- | --- |
| Linux AMD64, Docker Engine with the containerd image store, Compose and buildx | Complete-suite install, enrollment, all seven applications, restart, Docker daemon restart, backup, removal and restore are qualified on every change by the `Complete-suite installer` workflow on clean GitHub-hosted AMD64 Ubuntu runners |
| K3s with Restricted Pod Security and Helm, single node | The same complete-suite qualification with `FP_TARGET=helm`, on AMD64, by the same workflow's `helm` job ([section 14](#14-kubernetes-and-helm)) |
| macOS, Windows, Docker Desktop, rootless Docker, Podman | Not tested |
| Public exposure, public DNS, real certificates | Not supported in this preview |

## 2. Prerequisites

- **Linux with Docker Engine 28 or later**, the Docker Compose plugin and the Docker buildx plugin ([install Docker Engine](https://docs.docker.com/engine/install/)). Docker daemon access is root-equivalent.
- **Docker's containerd image store.** Signed application packages name images by digest, and only this store keeps those digests for locally built images. Enable it in `/etc/docker/daemon.json`, then restart Docker:

  ```json
  { "features": { "containerd-snapshotter": true } }
  ```

  Switching image stores hides images built under the previous store; it does not delete them. The installer refuses to run without this store.
- `bash`, `git`, `curl`, `jq` and `sha256sum` on the host. Compilers, Python, Node and PostgreSQL tools run in pinned containers.
- Network access the first time, to pull pinned base images and build dependencies.
- **Resources.** Measured on clean GitHub-hosted runners (4 vCPU, 16 GiB, `FP_CARGO_JOBS=4`): `install` took 25 to 27 minutes on AMD64 and 17 minutes on ARM64, almost all of it building. The build keeps every allowed core busy throughout, so a cloud provider's CPU-usage alerts may fire (one did on a 4 vCPU Droplet); a lower `FP_CARGO_JOBS` keeps a shared host responsive. Peak memory use was about 2.5 GiB during the build and 1.7 to 1.9 GiB with the complete suite running. The build left 25 GB of images, including build-stage images, and 23 GB of build cache, so allow at least 60 GB of free disk. After installation, `docker builder prune` reclaims it; note that it clears the build cache of every project on the host. Each qualification run records these figures in its `qualification.txt` artifact. Running in 4 GiB of memory has not been qualified yet ([#2](https://github.com/fuzzypeanut/fuzzypeanut/issues/2)).

`FP_CARGO_JOBS` sets parallel Rust compiler jobs (default 2). Each job can use more than 1 GiB of memory at peak. Raise it on machines with more memory to build faster; lower it to 1 on a 4 GiB machine. Rust builds share one Cargo registry and target cache between components, kept in the Docker build cache: third-party crates are downloaded and compiled once rather than once per image, and rebuilding after an update recompiles only FuzzyPeanut's own code.

> **Security note.** The deployment controller is given the Docker socket so that it can start and stop signed application containers. No web service or activation worker receives the socket. Run this only on a machine you control.

## 3. Install

### From a published development release

Each merge to `main` publishes a signed development release, not for production: every image on GHCR by digest, the seven signed application packages, a signed source index and `suite.json`, and the release's own installer. Installing one needs Docker Engine with the containerd image store, `bash`, `curl`, `jq`, `tar`, `sha256sum` and OpenSSL 3, but no clone, no buildx and no build: nothing is compiled, and it takes minutes instead of tens of minutes. Releases support Linux AMD64 (x86-64) only; ARM64 is not supported yet, and `install.sh` refuses such a machine before it downloads anything.

```bash
curl -fsSL https://fuzzypeanut.github.io/fuzzypeanut/dev/install.sh | bash
```

`install.sh` downloads the installer bundle, `fuzzypeanut-installer.tar.gz`, and verifies its signature with the FuzzyPeanut publisher key it carries. Nothing is unpacked or run unless the signature verifies. It then unpacks the bundle to `~/.local/share/fuzzypeanut-installer/<version>` (or `FP_INSTALLER_DIR`) and runs its `suite.sh install`. That installer installs its own release and no other:

1. It downloads `suite.json` and `suite.sig` and verifies them with the publisher key. It refuses a `suite.json` of another version, one that names another installer bundle than its own, or one of another release channel.
2. It downloads the source index. The release's own Registry image, pinned by `suite.json`, verifies it against the official index key fingerprint the installer carries, and checks that it offers the seven pinned versions. The installer also checks that the index is the development source's. An expired index is refused.
3. It fetches every platform, infrastructure and application image by digest, checks every blob against its digest, and loads the images into Docker's image store. Nothing pulls them again later, so running, `start`, `stop`, `backup`, `restore` and `reissue-certificates` need neither GitHub Pages nor GHCR.
4. It installs the seven applications from the release's tree, copied to `FP_HOME/runtime/sources/official` as the **official** local directory source. The platform fetches, verifies, provisions and activates each one, trusting the release publisher key for the `org.fuzzypeanut` namespace.

The rest of the installation is the same as from source, below. Run later commands with the unpacked installer, for example `bash ~/.local/share/fuzzypeanut-installer/<version>/tools/installer/suite.sh status`.

**Verifying the files yourself.** If you do not want to pipe `curl` into `bash`, download `install.sh` and `install.sh.sig` (or the bundle and its `.sig`) from the same address, save the publisher public key printed in `install.sh` as `publisher.pem`, check its fingerprint against the one in `tools/installer/official-release.json` in the repository, and run, for each file:

```bash
openssl pkeyutl -verify -rawin -pubin -inkey publisher.pem -sigfile install.sh.sig -in install.sh
```

**Mirrors and air-gapped hosts.** `suite.sh mirror DIRECTORY [amd64|arm64 ...]` copies the installer's own release into a directory: the source tree unchanged, `install.sh`, the bundle and their signatures, and every image blob of the chosen architectures (by default all platforms in the signed suite), the installer's helper image included. Carry the directory to a host with no network, verify `install.sh` as above, and run `FP_MIRROR=DIRECTORY bash DIRECTORY/install.sh`. It verifies everything against the same keys and contacts nothing else. An HTTPS copy of the directory works the same way with `FP_MIRROR=https://host/path/`. A mirror is usable while its source index is valid, 30 days after the release signed it; make a new one after that. To update an air-gapped installation, make a mirror of the newer release with that release's installer (`bash install.sh mirror DIRECTORY` on a connected host), then run `FP_MIRROR=DIRECTORY suite.sh update` with the installed one.

| Variable | Meaning |
| --- | --- |
| `FP_MIRROR` | A mirror directory or an HTTPS copy of one; nothing else is contacted |
| `FP_RELEASE_URL` | Where the release tree is served (default `https://fuzzypeanut.github.io/fuzzypeanut/dev/`) |
| `FP_IMAGE_REGISTRY` | A registry holding the release's images under the same digests (default `ghcr.io/fuzzypeanut`); a loopback registry is reached over plain HTTP |
| `FP_INSTALLER_DIR` | Where `install.sh` unpacks the installer |

**Updating a release installation.** Run `update` with the installer you installed with. It checks the release the official source offers (or `FP_RELEASE_URL`, or a mirror of the newer release in `FP_MIRROR`) and verifies its `suite.json` with the publisher key. If it is newer, the installer downloads that release's bundle and checks it against the digest `suite.json` names. It unpacks the bundle beside itself, in `~/.local/share/fuzzypeanut-installer/<new version>` by default, and continues with it. The newer installer updates as described in [Updating and rolling back](#updating-and-rolling-back), downloading its release instead of building. An older release is refused as a downgrade, and a tampered `suite.json`, a release of another channel or a bundle that does not match is refused. Each refusal changes nothing. Use the new installer for later commands, including `rollback`, which returns to the earlier release with that release's own installer. The installation keeps a copy of every installer it ran in `FP_HOME/installers`, so rollback needs no network.

```bash
bash ~/.local/share/fuzzypeanut-installer/<version>/tools/installer/suite.sh update
```

**Stable releases.** None has been published yet; `/stable/` will hold them from 1.0.0 on ([PRD 0095](prds/Todo/0095-stable-releases.md)). They are installed, updated and verified in the same way, with `https://fuzzypeanut.github.io/fuzzypeanut/stable/install.sh` and the keys in `tools/installer/official-release-stable.json`. A stable installation only updates to stable releases. An installation moves from development to stable with its data, once, by an `update` with the stable address:

```bash
curl -fsS https://fuzzypeanut.github.io/fuzzypeanut/stable/suite.json | jq -r .candidate.version        # made from this development release
cat "${FP_HOME:-$HOME/.local/share/fuzzypeanut}/tag"                                                    # what this installation runs
FP_RELEASE_URL=https://fuzzypeanut.github.io/fuzzypeanut/stable/ \
  bash ~/.local/share/fuzzypeanut-installer/<version>/tools/installer/suite.sh update
```

- **A stable release holds the code of the development release it was made from.** An installation of a newer development release is refused, because older code would run on newer data. Do not update it to the newest development release for this step. If you want to move to 1.0.0, stay on its candidate, whose version the project announces, until 1.0.0 is out. An installation that is newer already waits for the next stable release made from its version or a later one. It goes on running until then.
- The development release must trust the stable publisher key. Releases made shortly before 1.0.0 do, the candidate among them. An older installation is refused; it can only move by way of a development release that is not newer than the candidate.

A refused installation stays as it is. After the step it follows stable releases, and its installer refuses development releases. Only `rollback` returns to the development release, from the backup made before the update; whatever was written since is lost.

**On Kubernetes.** `curl -fsSL https://fuzzypeanut.github.io/fuzzypeanut/dev/install.sh | FP_TARGET=helm bash` installs the same release on a single-node cluster ([section 14](#14-kubernetes-and-helm)), with the same verification. The installer loads every image it verified into the node's containerd under the digest reference `suite.json` or the source index names, and the chart runs exactly those references, so the kubelet pulls nothing; `FP_MIRROR` works the same way. Neither `git` nor buildx is needed. Use the same `update` and `rollback` commands as on Compose. Keep the verified release blobs in `FP_HOME/release` for offline rollback.

### From source

```bash
bash tools/installer/suite.sh install
```

In a clone, `FP_SOURCE=local` is the default and the only choice: the clone installs what it builds. `install` does the following:

1. Builds every platform and application image. The platform, Documents, Spreadsheets and Presentations come from this checkout. Contacts, Files, Mail and Calendar come from their own repositories at the exact commits pinned in [`compat/suite.json`](compat/suite.json). Each commit is fetched once and checked, then kept in `~/.cache/fuzzypeanut/components`, so later builds need no network for it. To build your own checkout of one of them instead, set `FP_COMPONENT_DIR_FILES` (or `_CONTACTS`, `_MAIL`, `_CALENDAR`) to its directory. Images are tagged with this checkout's revision, so remove that application's two images (`fuzzypeanut-files` and `fuzzypeanut-files-web` with that tag) before rebuilding it.
2. Generates a local certificate authority, server certificates, database credentials, platform keys, a local publisher key, a local index key and the deployment controller's workload certificate authority.
3. Starts PostgreSQL, provisions a separate database and roles for each platform service, and runs migrations.
4. Creates the first administrator account, the default organization and its `members` group.
5. Publishes the seven applications, signed with the local publisher key, to the installation's local source, and installs each from it as an administrator would in the Shell. The platform fetches and verifies each package; the deployment controller creates its database and roles, runs its migrations, and generates its secrets and egress settings, then enrolls and starts it. Files object storage, the Mail and Calendar egress networks and the cross-application sharing directory are set up too.
6. Prints the workspace address and a one-time enrollment invitation.

**Sources.** The local source is a signed directory, `FP_HOME/runtime/sources/local`. It is the installation's only source, and its applications are signed with the local publisher key under the `org.fuzzypeanut` namespace. An installation from a published release has the official source instead (above). In the Administrative Shell, **Sources** lists it, and **Available plugins** installs plugins from any source an administrator adds. Installing needs no network: the local source works offline.

Every stage records its completion, so rerunning `install` after an interruption resumes where it stopped, and rerunning it on a finished installation changes nothing.

Settings are optional environment variables. They are recorded at the first `install` and reused afterwards.

| Variable | Default | Meaning |
| --- | --- | --- |
| `FP_HOME` | `~/.local/share/fuzzypeanut` | Private installation directory: certificates, keys, credentials, packages, state |
| `FP_PROJECT` | `fuzzypeanut` | Compose project name |
| `FP_ORGANIZATION` | `household` | Default organization identifier |
| `FP_ORGANIZATION_NAME` | `Household` | Organization name people see; administrators can change it under **Organization profile** |
| `FP_ADMIN_NAME` | `Administrator` | First administrator's display name |
| `FP_APP_HOST`, `FP_ADMIN_HOST` | `fp-app.localhost`, `fp-admin.localhost` | Browser host names, included in the server certificates |
| `FP_APP_PORT`, `FP_ADMIN_PORT` | `8443`, `8444` | HTTPS ports |
| `FP_BIND` | `127.0.0.1` | Listen address for both Shells |
| `FP_MAIL_PUBLIC_HOSTS` | unset | Set to `1` at the first install to let Mail reach public IMAP and SMTP hosts. By default Mail has no outbound access. Afterwards `outside-access` changes it (section 8). |
| `FP_FILES_EXTERNAL_STORAGE` | unset | Set to `1` at the first install to let Files reach the external storage you approve with `files-external-storage` (section 8). By default Files reaches only the bundled storage. Afterwards `outside-access` changes it. |
| `FP_CONTACTS_MIGRATION` | unset | Set to `1` at the first install to let Contacts reach the import sources you approve with `contacts-migration` (section 8). Afterwards `contacts-migration-access on` or `off` changes it. |
| `FP_CARGO_JOBS` | `2` | Parallel Rust compiler jobs |
| `FP_COMPOSE_OVERRIDE`, `FP_MAIL_SUBNET`, `FP_CALENDAR_SUBNET`, `FP_FILES_EXTERNAL_SUBNET`, `FP_CONTACTS_MIGRATION_SUBNET` | unset | An extra Compose file and egress subnets, for hosts whose Docker address pools are exhausted |

Keep `FP_HOME` private and out of shared folders and Git. The installer creates it with owner-only permissions. Only the enrollment invitation is ever printed.

### Using an external identity provider

By default, people sign in with fp_auth, the bundled sign-in service (password, authenticator, passkeys, recovery codes). Instead, an installation can sign in through an external OpenID Connect identity provider such as Keycloak or Authentik, with no fp_auth at all: no fp-auth or admin-auth container, image or database (PRD 0041). Choose this at the first `install`; it cannot be switched in place later.

1. At the provider, create a client for FuzzyPeanut using the authorization code flow with PKCE `S256`. Register exactly these two redirect URIs, with your host names and ports:

   ```
   https://fp-app.localhost:8443/api/v1/auth/oidc/callback
   https://fp-admin.localhost:8444/api/v1/auth/oidc/callback
   ```

2. Install with the provider's settings:

   ```bash
   FP_IDENTITY=oidc FP_OIDC_ISSUER=https://login.example.net/realms/household FP_OIDC_CLIENT_ID=fuzzypeanut \
   FP_OIDC_CLIENT_SECRET_FILE=/path/to/client-secret FP_OIDC_EGRESS=192.0.2.17 \
       bash tools/installer/suite.sh install
   ```

   | Variable | Meaning |
   | --- | --- |
   | `FP_IDENTITY` | `oidc` for an external provider; `fp_auth` (the default) for the bundled sign-in service |
   | `FP_OIDC_ISSUER` | The provider's exact issuer URL. It must be `https://` with a host name, and the provider's discovery document must name the same issuer, character for character. |
   | `FP_OIDC_CLIENT_ID` | The client from step 1 |
   | `FP_OIDC_CLIENT_SECRET_FILE` | Optional: the absolute path of a file holding the client's secret, for a confidential client. The installer copies it into `FP_HOME`. |
   | `FP_OIDC_EGRESS` | The one IP address of the issuer's host the installation may reach. Every connection to the provider goes to this address, and its certificate must be valid for the issuer's host name. |
   | `FP_OIDC_CA_FILE` | Optional: the certificate authority of the provider's certificate, when it is not publicly trusted. Preflight verifies strictly (RFC 5280): the CA needs a `keyUsage` extension and the server certificate an `authorityKeyIdentifier` |

   Before it creates anything, `install` fetches the provider's discovery document from `FP_OIDC_EGRESS` and stops, with a message beginning `OIDC_`, if the issuer differs, the provider is not on HTTPS, an endpoint is outside the issuer's origin, or the provider does not offer the code flow with PKCE `S256`.

3. `install` prints the two redirect URIs again and a one-time link, `https://fp-admin.localhost:8444/#invitation=…`. Within one hour, the first administrator opens it and signs in at the provider. The identity that signs in becomes the administrator's. `renew-enrollment` issues a new link if it expires.

With an external provider:

- **Members.** An administrator invites people under **Membership** or **Manage accounts**. The invited person chooses **Use an enrollment invitation**, enters the code and signs in at the provider. Accounts are never matched by email address or user name.
- **Appointing an administrator** needs a fresh sign-in at the provider (`prompt=login`, `max_age=300`): Identity accepts it only if the provider reports, in the ID token's `auth_time`, a sign-in in the last five minutes. Requiring multi-factor authentication is the provider's job. If the provider does not report it (in `amr` or `acr`), the Administrative Shell shows a warning after the change; configure multi-factor authentication for administrators at the provider. To require a specific `acr` value, set `FP_OIDC_STEP_UP_ACR` when installing (Compose).
- **Not available:** passwords, authenticators, passkeys and recovery codes; resetting another account's authenticator; and CardDAV and CalDAV device passwords, which are refused with `DEVICE_CREDENTIALS_UNAVAILABLE`. Phones can't synchronize Contacts or Calendar on such an installation. Contacts and Calendar explain this where the **Connected devices** control would be.
- **When the provider is down,** nobody can sign in, and there is no fallback to another method. People already signed in keep working until their sessions end.
- **Recovering the first administrator** (`recover-administrator`, [section 11](#recovering-the-first-administrator)) revokes the account's sessions and devices and disables its provider sign-in, then prints a one-time recovery link. Whoever opens it and signs in at the provider becomes the administrator. Recovering the provider account itself (a lost password or second factor) is done at the provider.
- **Kubernetes:** the same variables work with `FP_TARGET=helm`. The chart value `identity.provider: oidc` then requires `oidcProviders` entries for both Shells ([section 14](#14-kubernetes-and-helm)).
- Installing from a published release with `FP_IDENTITY=oidc` is not available yet, because releases don't carry the OIDC adapter image. Install from a clone.

## 4. Trust the development certificate

Both Shells use certificates issued by the installation's local CA, `runtime/development-ca.crt` in `FP_HOME`.

1. Import **only** `development-ca.crt` as a trusted *website* authority, preferably in a dedicated browser profile.
   - **Firefox:** Settings, Privacy & Security, Certificates, View Certificates, Authorities, Import.
   - **Chromium:** Settings, Privacy and security, Security, Manage certificates, Authorities.
2. Never copy the CA **private key**. It stays in `FP_HOME`.
3. Browsers normally resolve `*.localhost` to loopback. If yours does not, add `127.0.0.1 fp-app.localhost fp-admin.localhost` to the hosts file.

## 5. Enroll the first administrator

1. Open the Administrative Shell, by default **https://fp-admin.localhost:8444**.
2. Choose **Use an enrollment invitation** and enter the code `install` printed. It is also in `runtime/credentials/enrollment-invitation`. It expires after one hour; see [section 11](#11-certificates-and-enrollment-renewal) if it lapses.
3. Choose your password.
4. Scan the QR code with a TOTP authenticator app, or enter the manual key, and confirm with a current code.
5. Save the **recovery codes** offline. Each works once.
6. Sign in.

The account becomes an installation administrator and a member of the default organization and its `members` group, with access to all seven applications. Both Shells share one replay-protected authenticator: when signing in to the second Shell, wait for the **next** code.

## 6. The two Shells and remote access

| Shell | Default URL | Purpose |
| --- | --- | --- |
| Application Shell | https://fp-app.localhost:8443 | The workspace and its seven applications |
| Administrative Shell | https://fp-admin.localhost:8444 | Accounts, organizations, groups, application access and plugin administration. It never runs application code. |

PostgreSQL, the authorities, the Registry, object storage and application workloads publish no host ports.

**Remote access.** The recommended way to use an installation on another machine is to keep the loopback binding and forward both ports over SSH from your workstation:

```sh
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:8443:127.0.0.1:8443 -L 127.0.0.1:8444:127.0.0.1:8444 user@server
```

Copy only `development-ca.crt` to the workstation and trust it there. The invitation clock starts when `install` finishes, so have the browser ready.

To serve a trusted private network directly, install with `FP_BIND` set to the server's private address and `FP_APP_HOST`/`FP_ADMIN_HOST` set to names that resolve to it on your network, for example through your router's local DNS. The host names are written into the certificates at install, so choose them before installing. Do not expose the ports to the internet.

### Clients that share one address

FuzzyPeanut allows 60 failed sign-ins in a minute from one client address, and 8 for one account. Successful sign-ins do not count. Of everything that needs the sign-in service, one address can have 4 requests worked on at once and 124 more waiting; what comes on top is refused with `503`. The client's address is that of the connection to the Shell. FuzzyPeanut 1.0 has no setting for a trusted proxy and does not read `X-Forwarded-For`, so in these cases all clients share one address and its limit:

- **A reverse proxy or load balancer** in front of the Shells. Let the proxy itself limit the requests of each client to `/api/v1/auth/`. Without that, one client can use up the limit, and nobody can sign in through the proxy until the minute ends.
- **The loopback binding**, also over SSH forwarding, and `suite.sh forward`. These are for a few people who trust each other.
- **Kubernetes**, when its load balancer replaces the client's address. Whether it does depends on the load balancer, so check yours.
- **An office or home** behind one IPv4 address. The limit is meant to be wide enough for that.

People who are already signed in keep working. Only what they do with their own credentials, such as a password change or the list of their passkeys, counts for the address too. When its limit is used up, they are asked to wait a minute (`429`). A password sign-in on a browser where the member has signed in during the last 90 days has a limit of its own for failed attempts, but it shares the waiting line of its address.

## 7. Accounts, organizations and permissions

Use the Administrative Shell:

- **Accounts.** Create an account and issue a one-hour enrollment invitation. The person enrolls as in [section 5](#5-enroll-the-first-administrator). An account that signs in only through an external provider can be given an invitation too. It adds a local password and authenticator and keeps the external sign-in.
- **Organizations.** Under **Membership**, add the account to the default organization. Then, under **Groups**, add it to `members`. Organization membership alone grants nothing. **Invite new member** does the first step in one go: it creates the account and a one-hour organization invitation. The account joins the organization, with no groups, when its holder finishes enrollment.
- **Lost authenticator.** If someone loses their authenticator, recovery codes and passkeys, look the account up under **Accounts** and choose **Reset authenticator**. Confirm with your own password and a fresh authenticator code. The reset immediately ends the account's sessions and revokes its password, authenticator, recovery codes, passkeys and device passwords. External sign-in, memberships and data are kept. You get a one-time, one-hour invitation for the person to enroll new credentials as in [section 5](#5-enroll-the-first-administrator). Verify the request first, as for [recovery](#recovering-the-first-administrator). Any account administrator can reset another account, including another administrator. Nobody can reset their own account (use **Account → Local credentials** instead) or the first administrator's (use `recover-administrator`).
- **Application access.** Every member of `members` can open all seven applications. Use **Application access** only for additional roles or entitlements.
- **Administrative functions of applications.** Some applications have functions with a permission of their own: storage limits in Files, and rooms and equipment in Calendar. A new installation gives them to the first administrator only, never to `members`.
- **Disabling an application.** Under **Manage plugins**. An application that requires the disabled one stops as well, for example Calendar without Contacts, and serves again when you enable the other one. The dialog names these applications first, and all data is kept.

Sharing a calendar, folder, document, workbook, deck or mailbox happens inside the application. The application offers every current member of `members`, plus the `members` group itself, as recipients. Removing an account from `members` takes away its application access and its sharing-directory entry on its next request. The applications keep their own sharing records, but the account cannot open them without application access. Installations made before this change keep the earlier policy, which granted applications to the first administrator only.

**Administrative functions after an update.** `update` never changes who may use an application. An installation made before the installer knew an administrative permission, such as the one for rooms and equipment, therefore gives it to nobody. The update cannot tell whether you left it out on purpose, so it only names the application. To give the permission to the first administrator, run:

```bash
bash tools/installer/suite.sh grant-administration calendar
```

The command changes nobody else's access and needs no restart. It refuses if the organization's policy denies the permission or the first administrator may no longer install applications. Run it again to give the permission back after it was withdrawn.

It also refuses if the installation's ceiling, `FP_HOME/runtime/authorization/ceiling.json`, does not cover the permission. Very old installations have such a file. Add `"applicationActions": "administrator-approved"` to it, so that the ceiling covers whatever an administrator admits for an installed application, then run `suite.sh stop`, `suite.sh start` and the command again. If the ceiling names the permission under `deny`, that entry must be removed too, because it overrides everything else.

An update can also bring a route with a new permission that every member needs. Members are refused there until they have it. The update names the application, the permission and the route, and changes nothing. To give it to `members`, start from the organization's current policy (`organization_policy.snapshot`) and its revision, add the following, and run `install-policy` with that revision, as for [settings permissions](components/authorization/README.md#settings-permissions):

1. The permission to `organization.allow`, and to the list of the application in `application_actions`, for example `"org.fuzzypeanut.calendar": ["PERMISSION"]`. The ceiling described above must cover it.
2. An entry in `entitlements`:

```json
{"groupId": "members", "effect": "allow", "action": "PERMISSION",
 "resource": {"organizationId": "household", "owner": "org.fuzzypeanut.calendar", "type": "platform.route",
              "id": "ROUTE", "capabilityVersion": "1.0.0"}}
```

**Settings and diagnosis permissions.** The administrators of a new organization can change its settings and look at what applies to a member. An organization that already exists when you update keeps exactly the permissions it had, so administrators without these two do not receive them. [Settings permissions](components/authorization/README.md#settings-permissions) shows what to add to the organization's policy and how to install it.

## 8. Storage and Mail

- **Databases.** One PostgreSQL instance on the persistent Compose volume, with a separate database and roles for each service and application.
- **Files content.** A private S3-compatible provider (VersityGW) on an internal network and a persistent Compose volume. It publishes no host port, and browsers never receive its credentials. The default quota is 10 GiB per member. All limits of the applications are in [Limits](docs/limits.md).
- **Mail.** Mail 1.0 connects to existing mail servers with IMAP and SMTP. By default it can reach no outbound host. `suite.sh outside-access mail-public-hosts on` allows public hosts ([below](#access-to-servers-outside)). Many public providers require OAuth, which is not implemented yet. Hosting mail for your own domain is not part of 1.0 and is planned next ([PRD](prds/Todo/0058-integrated-mail-hosting.md)). **Development previews only: do not connect real email accounts.**
- **A private mail server.** To offer a household IMAP/SMTP server, for example one on your own network or one whose certificate comes from your own certificate authority, describe it in a JSON file and run `bash tools/installer/suite.sh mail-servers FILE`. The command validates the list, replaces any earlier one, and restarts Mail. Members then pick the server by name when they connect an account.

  ```json
  {"servers": [{"id": "household", "name": "Household mail",
                "imap": {"host": "mail.home.arpa", "port": 993, "security": "tls"},
                "smtp": {"host": "mail.home.arpa", "port": 465, "security": "tls"},
                "ca": "-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----\n",
                "domains": ["home.arpa"]}]}
  ```

  `security` is `tls` or `starttls`. `ca` is optional; leave it out for a server with a publicly trusted certificate. `domains` optionally suggests the server for addresses in one domain. Mail may connect to private addresses only for servers listed here. Mail reaches servers through its egress network, which reaches only containers attached to it unless public hosts are allowed. A server elsewhere on your network therefore needs `outside-access mail-public-hosts on`. On Helm, each server also needs `network`, the address block Mail may reach it on, such as `"network": "192.168.1.20/32"` (no wider than /24, or /64 for IPv6, and with a numeric prefix, not a mask such as `/255.255.255.0`); see [section 14](#14-kubernetes-and-helm).
- **Calendar subscriptions.** Members can subscribe to calendars on the servers you name with `suite.sh outside-access calendar-subscriptions add HOST` ([below](#access-to-servers-outside)). By default there is none, and Calendar has no outbound access.
- **External storage for Files.** An operator can let Files keep some folders on an S3-compatible service, such as Backblaze B2, Wasabi or a MinIO server on your network. Run `bash tools/installer/suite.sh outside-access files-external-storage on`, which gives Files outbound network access on its external storage network (no other application gains it, and Files connects only to the endpoints you list). Then describe the destinations and their credentials in a JSON file and run `bash tools/installer/suite.sh files-external-storage FILE`. The command validates the list, replaces any earlier one with its credentials, and restarts Files. An administrator then creates external folders on these destinations in Files' **Storage administration** and gives members or groups access.

  ```json
  {"destinations": [{"id": "b2", "name": "Household B2", "endpoint": {"host": "s3.us-west-004.backblazeb2.com", "port": 443},
                     "bucket": "household-files", "region": "us-west-004", "prefix": "fuzzypeanut",
                     "accessKeyId": "...", "secretAccessKey": "..."}]}
  ```

  `id` is up to 40 lower-case letters, digits and hyphens. Files always uses HTTPS. `ca` (PEM text) is optional: without it the provider must present a publicly trusted certificate, and with it only that certificate authority is trusted. `region` defaults to `us-east-1`, `prefix` to none. Use a bucket or prefix only for this installation: Files stores content there in its own format (not browsable as named files), and removes objects under the prefix that it no longer references. **Without a prefix, that is the whole bucket: Files can delete objects older than a day that something else stored there, including another FuzzyPeanut installation.** External folders have their own quota and no trash. The credential file stays in `FP_HOME/runtime` with owner-only permissions. Real providers are an owner check ([owner checklist](docs/owner-checklist.md)).
- **Direct imports into Contacts.** Contacts can copy contacts straight from another CardDAV server, Google or Microsoft once two things are in place. Both need a Contacts release that declares the inputs `contacts-migration` and `contacts-migration-oauth`; earlier releases import files only, and the first command says so.

  1. *Approve the sources.* Describe them in a JSON file and run `bash tools/installer/suite.sh contacts-migration FILE`. It checks the whole file before it changes anything, replaces the earlier list with its sign-in clients, and restarts Contacts.
  2. *Allow the network access.* Run `bash tools/installer/suite.sh contacts-migration-access on`. Until then Contacts cannot reach any source. `off` closes it again and keeps the list. `FP_CONTACTS_MIGRATION=1` does the same at the first install; later, only this command changes it. No other application gains access.

  ```json
  {"destinations": [{"origin": "https://dav.example.org", "carddav": true},
                    {"origin": "https://nas.example.org:8443", "carddav": true, "address": "192.168.1.20", "ca": "-----BEGIN CERTIFICATE-----\n..."},
                    {"origin": "https://oauth2.googleapis.com"}, {"origin": "https://people.googleapis.com"},
                    {"origin": "https://login.microsoftonline.com"}, {"origin": "https://graph.microsoft.com"}],
   "redirectUri": "https://fp-app.localhost:8443/apps/household/org.fuzzypeanut.contacts",
   "google": {"clientId": "...", "clientSecret": "..."},
   "microsoft": {"clientId": "...", "clientSecret": "...", "tenant": "common"}}
  ```

  `origin` is `https://`, a host name and an optional port, without a path; there can be 32. `carddav` offers the server to users as a CardDAV source. `address` pins the origin to one address, which a server on your own network needs. `ca` (PEM text) is for a server without a publicly trusted certificate. Leave out `google` or `microsoft` if you do not use them; each needs its two origins listed as above. `redirectUri` is needed with either one: `https://`, your application host and port, `/apps/`, your organization and `/org.fuzzypeanut.contacts`. Register exactly this address with the provider; the command prints the expected one if yours differs.

  On Compose, `contacts-migration-access on` gives Contacts a network with outbound access, and Contacts itself connects only to the listed origins. On Helm, the chart's `fp-egress-profile-contacts-migration` policy admits public IPv4 addresses on port 443 and each pinned `address` on its own port, so an origin on another port needs `address`. The sign-in clients stay in `FP_HOME/runtime` with owner-only permissions, apart from the list. Real providers have not been tried yet.

### Access to servers outside

Mail, Files, Calendar and the AI plugin reach no server outside the installation until you allow it. Show and change this at any time:

```sh
bash tools/installer/suite.sh outside-access                                  # show the current state
bash tools/installer/suite.sh outside-access mail-public-hosts on             # or off
bash tools/installer/suite.sh outside-access files-external-storage on        # or off
bash tools/installer/suite.sh outside-access calendar-subscriptions add HOST  # or remove HOST, or off for all
bash tools/installer/suite.sh outside-access model-servers FILE               # or off
```

Each command restarts only the application concerned, on Compose and Helm. On Helm the command takes about a minute, because it waits until the old Pod, which still has the earlier access, has ended; the application is away for about ten seconds of it. The choice stays through restarts and updates and is part of the backup, so `restore` and `rollback` return to the choice of that backup. A disabled application stays disabled. On Compose this opens the application's own network, and the application itself connects only to the hosts it accepts. That network also reaches your local network, so an attacker who had taken over the application could too. On Helm a network policy also limits the addresses and ports. Contacts has its own command, `contacts-migration-access`.

**Calendar servers.** `HOST` is a name such as `calendar.example.org`, or `calendar.example.org:8443` for another port than 443. `add` looks up its address, shows it and allows only that one.

- **The address is fixed until you run `add` again.** If the server moves, Calendar shows "The last refresh could not download the calendar." below the subscription; then run the same `add` again. Large providers change their addresses often, so their calendars can stop this way at any time.
- **No server on your own network.** Internal addresses, such as `192.168.1.20`, are refused. This is a limit of this release.
- Calendar follows no redirect, so a link that leads to another host does not work.

Instead of `add`, `calendar-subscriptions FILE` replaces the whole list, with at most 32 servers. Use it for a server without a publicly trusted certificate, whose certificate authority goes into `ca`:

```json
{"destinations": [{"origin": "https://calendar.example.org", "address": "203.0.113.10"},
                  {"origin": "https://club.example.org:8443", "address": "203.0.113.20", "ca": "-----BEGIN CERTIFICATE-----\n..."}]}
```

**Model servers for AI.** The AI plugin sends members' texts to language models. `FILE` lists the servers it may use, and an administrator chooses among them in AI. The command replaces the whole list. On Compose the first list also makes a network for the plugin. If you install the plugin before that, its installation waits (`EGRESS_BINDING_REQUIRED`) and goes on after the command. If the host has no free address range left, name one: `FP_MODELS_SUBNET=198.18.250.0/28 bash tools/installer/suite.sh outside-access model-servers FILE`.

```json
{"allowPublicHosts": false,
 "installation": {"hosts": ["office.example.com"], "addresses": ["203.0.113.7"]},
 "servers": [{"name": "Our model", "host": "ollama", "port": 11434, "addresses": ["10.1.2.3"], "inside": true, "tls": false}]}
```

- `addresses` holds every address, or block of addresses, that the name may have. On Kubernetes, name the address of the Pod for a server in the cluster, not the one of its Service.
- `inside` is `true` only if your organization runs the server and it passes no text on. FuzzyPeanut cannot check that. Members see it before they send anything.
- `tls` is `true` unless you write `false`, which only a server inside may have. `ca` (PEM text) is for a certificate of your own authority.
- `allowPublicHosts` lets an administrator also enter servers on the internet, always with TLS on port 443. It needs `installation`, the host names and public addresses of this installation, so that no connection leads back to it.

The command is for the plugin `org.fuzzypeanut.ai`. Plugins of other publishers can ask for the same profile, `model-servers`. On Compose such a plugin gets the list when it is installed or enabled, and the command ends without a change while it runs: disable it, run the command, enable it again. This holds for `off` too: until then the access stays open. On Kubernetes only `org.fuzzypeanut.ai` gets the list.

## 9. Start, stop, status and health

```bash
bash tools/installer/suite.sh start     # platform services, then every installed application
bash tools/installer/suite.sh stop      # applications, then platform services; data is kept
bash tools/installer/suite.sh status    # platform services and each application workload
bash tools/installer/suite.sh health    # both Shells over TLS, sign-in, every installed application, certificate expiry
```

Docker keeps the last 30 MB of the log of each platform service and application: three files of 10 MB. An application container that was created before this limit existed keeps its old log settings until the application is installed or updated again. On a host that uses another log driver than `json-file`, set the `logging` of the platform services in a file named by `FP_COMPOSE_OVERRIDE`; application containers always use `json-file`. On Kubernetes, the kubelet rotates the logs.

If you change the database password of a platform service by hand, restart that service. It reads its credential file only when it starts. Its open connections continue to work with the old password for up to 30 minutes, and new ones fail.

Platform services restart automatically with the Docker daemon. The controller starts an active application again when its workload is missing or its container has ended, so after a Docker or host restart the applications follow the platform by themselves within a few minutes; `start` does it at once. An application that keeps ending is tried less and less often, up to every ten minutes. For the same reason `docker stop` does not keep a single application stopped: disable it in the Administrative Shell, or stop the whole installation with `stop`. On Kubernetes the controller leaves a Deployment that was scaled to 0 as it is, and creates a deleted one again. `health` fails if Identity, Authorization or a sign-in service does not answer within 15 seconds, and names it. It also fails and names each installed application that is not running; `start` starts it again. One that an administrator disabled or uninstalled does not count. While the Registry gives the controller no answer or only errors, running applications go on. One that is disabled or uninstalled in that time cannot be reached by members any more, but it runs on, and can go on with work in the background such as fetching mail, until the Registry answers the controller again. `health` fails if a certificate has expired, and `health`, `status`, `start` and `backup` warn when one expires within 35 days ([section 11](#11-certificates-and-enrollment-renewal)).

## 10. Backup and restoration

```bash
bash tools/installer/suite.sh backup [DIRECTORY]          # default: FP_HOME/backups/<time>
bash tools/installer/suite.sh restore DIRECTORY --replace-data
```

A backup is a consistent set, taken without stopping the installation. Files content is copied first, while everything runs. Then every service and application is paused for a moment. During the pause PostgreSQL keeps the state of every database for the backup, and the keys and what changed in the storage meanwhile are copied. The databases, in that state, and the packages are copied after the pause, while everybody works on.

**What users notice.** During the pause pages do not answer. Afterwards everybody is still signed in. What was open at that moment can fail:

- A new page or request waits and is answered after the pause. One that was already being handled can fail with an error; repeat it.
- An upload in the browser stops with an error if the pause lasts more than a few seconds. **Retry** continues it where it left off; what was uploaded is kept.
- A download, or a transfer over WebDAV, ends with an error if the pause lasts more than about four seconds. Start it again; a file is never stored half.
- Mail that was being sent is sent after the pause. If the mail server's answer was lost, Mail says that the outcome is unknown and does not send the message twice. New mail waits at your mail provider.

The size of the databases and of the content does not matter for the length of the pause. The number of files does, because each one is checked for a change: about five seconds for each 100,000 files on a busy test machine. `backup` prints how long the pause was. For a small household expect some seconds, on a busy or slow machine more, and make backups of a large installation when few people work.

**The longest pause is 60 seconds.** If the copies are not complete by then, the services continue, and the backup is refused and removed. The same happens when a long transaction locks a table for more than ten seconds; run `backup` again when it has ended. If it is always too slow, make the backup while FuzzyPeanut is stopped, which has no limit: `suite.sh stop`, `suite.sh backup`, `suite.sh start`. `FP_BACKUP_PAUSE_LIMIT` sets another limit in seconds. Above 60, Mail can lose its claim on a message that it is sending, and more messages end with an unknown outcome.

**While the databases are copied**, which can take minutes with several gigabytes, everything works except that no application is installed, updated or removed. The Administrative Shell accepts such a request and shows **Waiting for deployment and readiness**; it continues by itself when the databases are copied. A backup that starts while an application is being installed or updated is refused before the pause. PostgreSQL also cannot reclaim the space of deleted records during that time.

`backup` says what it waits for. On Helm it copies the storage through a Pod that must start first, before the pause. While that Pod does not start, for example because the node is full or an image is still being pulled, the reason is printed every ten seconds, and after ten minutes the backup is given up. Nobody notices this wait.

One command at a time works on an installation. A second backup, or a backup during an update, a restore or a start, is refused, and the reverse too.

If a backup fails, is interrupted or runs out of disk space, the services continue and the partial backup is removed. If the command itself is killed (`kill -9`), the services still continue, and you remove the directory ending in `.partial` yourself. The pause also ends when the command is suspended (Ctrl-Z); the backup is then refused when you resume it. A second process of `backup` sees to this. If it ends together with the command, for example in a power cut, or on Kubernetes when the machine on which you run `backup` is lost, services can stay paused: run `suite.sh start`, which starts everything again. While it runs, a backup needs free space for the uncompressed databases and packages in addition to its final size.

**What is outside this installation is not in the backup.** Of folders on [external storage](#8-storage-and-mail) it holds only the records, not the content. Back up that storage with its provider's own means, for example versioning, and keep deleted content at least as long as your backups: after a restore, a file whose content was deleted there since the backup cannot be read. The installer always runs its own PostgreSQL. If you run the components yourself with another database server, this command does not back it up.

| File | Contents |
| --- | --- |
| `postgres.sql.gz` | Every database |
| `storage.tar.gz`, `storage-changes.tar.gz`, `storage-files.gz` | Files content in object storage, what was new or changed when the services were paused, and the list of all files at that moment |
| `generated-secrets.json`, `packages.tar.gz` | On Helm only: the generated secrets and the packages kept in the cluster |
| `installation.tar.gz` | `FP_HOME`: CA, keys, credentials, signed packages, settings and installer state |
| `SHA256SUMS` | Checksums, verified before restore |

Backups contain credentials and are written with owner-only permissions. Keep them off shared folders and out of Git, and copy them to separate storage.

`restore` **replaces** the installation's data, which is why it requires `--replace-data`. Before it stops or deletes anything, it checks that the backup is complete and passes its checksums, that its storage archives hold every file that its list names, that it was made by the revision of this checkout, and that every image it needs is on this host. It also refuses a backup that would make a revoked publisher key trusted again ([docs/release-keys.md](docs/release-keys.md#rollback-and-revoked-keys)). If any check fails, the running installation and its data stay as they are. Restore on the machine that made the backup, or run `install` from the same commit first. The qualification workflow backs up a seeded installation, deletes it completely, restores it and checks that all seven applications mount and that the seeded contact, folder and file content are intact.

**What applications do after a restore.** Older data can contain a key or an approval that somebody deleted since the backup. So every `restore` and `rollback`, also the one of a failed update, tells the applications that older data was put back. An application can then ask for approvals again. If you put a database back in another way, for example from a copy of the disk, run `bash tools/installer/suite.sh renew-data-mark` as soon as the data is in place, before anybody works. It stops and starts the whole suite. The mark is in `FP_HOME/data-mark` and in no backup. If the file is missing, the next `start` makes a new one.

**Backups from before 1.0.** With the development installers from 28 December 2026 until 1.0.0, a restore can end with `tar: Cannot rename`, when content was deleted and stored while the backup was made. The data of the installation is already deleted then, but the backup can be repaired. Make a copy of the backup directory, change into the copy, run these commands, and restore the copy with the same installer:

```bash
docker run --rm --network none -v "$PWD:/backup" --entrypoint bash \
    postgres@sha256:6ffe8a1f493d046f17c6ba72238347d9b9c63bf90d1dd385ecee394942eaf8bc -euc '
    mkdir /tmp/changes
    tar xzpf /backup/storage-changes.tar.gz --numeric-owner -C /tmp/changes
    tar czf /backup/storage-changes.tar.gz --numeric-owner -C /tmp/changes .'
rm SHA256SUMS && files=(*) && sha256sum -- "${files[@]}" >SHA256SUMS
```

Content that was deleted during the backup can come back in the storage, where nobody sees it. In rare cases such a backup lacks a file that was stored while it was made. So make a new backup right after the update to 1.0.0.

### Updating and rolling back

To update a source installation, bring the checkout to the new release (for example `git pull`), then run the command below before any other: `start` from the newer checkout can ask for images that the installed revision does not have. A release installation runs `update` with its installer instead ([section 3](#from-a-published-development-release)); the steps are the same, except that step 2 downloads and verifies the new release's images by digest instead of building them.

```bash
bash tools/installer/suite.sh update
```

The steps:
1. Checks that the installed revision and its images are still present, so that a failed update can return to them.
2. Builds the new revision's images. The installation keeps serving while it builds.
3. Stops every application and platform service, then takes a full backup under `FP_HOME/backups/before-update-REVISION-TIME`. Nothing can write between the backup and the update, so the backup holds everything saved before the update started.
4. Migrates the platform databases and starts the new platform.
5. Publishes each application whose signed release version changed to the local source and reinstalls it from there. It retires the running version with its data kept, and the deployment controller migrates the existing database and starts the new version. Applications whose release is unchanged restart on their existing version.

**Credentials that an earlier release left behind (Docker Compose).** If the container of an application was already gone when the application was disabled or uninstalled, a deployment controller before 1.0.0 kept that container's credentials in `FP_HOME/runtime/workload-credentials` and did not withdraw its key. This release removes both in that case. It does not remove what an earlier release left, because the files do not say which installation they belonged to. They stay in that private directory, and in backups, until the installation is removed.

**Permissions that a new release replaces.** A release can split or rename a permission of an application. If the new permissions allow no more than the earlier one did, `update` gives them to the same groups and members. It does not if the operator or the organization has closed one of them, if the policy has no room, or if Authorization has not received every earlier report about the application in time. It names the application, the permissions and how many have them: with a published release before it stops anything, from a clone after the backup. It does not wait for an answer. In every other case the update gives the new permission to nobody and names the application at its end. An administrator then decides under **Manage plugins**. Until then nobody can use the functions that need the permission.

#### Applications that do not run during an update

| Application | What `update` does |
| --- | --- |
| Disabled in the Administrative Shell | Leaves it disabled and keeps its data. **Enable** then starts it at the new release, after you review its permissions and approve the network access and secrets that this release declares for the first time. |
| Requires an application that is disabled or uninstalled, for example Calendar without Contacts | Disables it as well, because the new release cannot start without the other one. Enable the required application first, then this one. This also happens if only the new release has that requirement, so an application that was running can stop; `update` lists these applications before it stops the first one. |
| Uninstalled, or never installed | Skips it. After the update, **Available** offers the new release. |

An application that is enabled but does not run for another reason, for example because its workload failed, still stops the update, which returns to the earlier revision.

An installation made before applications were installed from the local source cannot be updated this way. That includes `FP_TARGET=helm` installations made before Helm moved to the local source, and the owner development workspace, whose application databases were created under earlier migrations. `update` refuses it and changes nothing. Back it up, remove it, install this release, and re-create the data.

An installation made before the applications moved to the `org.fuzzypeanut` namespace ([PRD 0040](prds/Todo/0040-official-container-distribution.md) R-12) cannot be updated either. Its applications run as `org.example.*` plugins, and a plugin's database, permissions and grants belong to its ID, so they cannot be renamed in place. `update` refuses it and changes nothing. Back it up, remove it, install this release, and re-create the application data. The backup can still be restored with the earlier revision's installer.

The steps never run two revisions at the same time. If you deploy the components yourself and replace them one by one, update the deployment controller before the Registry, because an older controller beside a newer Registry can leave an active application without its workload ([deployment controller](components/deployment-controller/README.md)). Also update Identity before the Gateways. An Identity from before the open-transfer check (migration `0027`) refuses that check as invalid, so a newer Gateway ends every WebDAV transfer about five seconds after it began. Shorter requests work, nothing of an interrupted upload is stored, and transfers work again once Identity is updated. Identity's migration `0028` waits up to 15 seconds for its lock, and sign-ins can fail meanwhile. The clocks of the machines that run Identity and PostgreSQL must agree within a minute.

If the build fails, nothing has changed. FuzzyPeanut is unavailable from step 3 until the update finishes. If stopping, renewing the certificates or the backup fails, `update` starts the earlier revision again. If any step after the backup fails, `update` stops everything again and restores the backup, so the installation returns to the earlier revision with all of its data. If an update is interrupted, for example by a power cut, the installation stays stopped and `start` refuses to run. Run `update` again: it restores the backup first, then asks you to rerun it.

**New inputs need your approval.** A new release of an application can declare an input that its earlier release did not have: a network profile (`egress`) or a secret (`secret`). `update` never approves one by itself. It stops before it retires any application, restores the backup, and prints the new inputs with the command that approves exactly those:

```bash
bash tools/installer/suite.sh update --approve-input org.fuzzypeanut.contacts:egress:contacts-migration \
    --approve-input org.fuzzypeanut.contacts:secret:contacts-migration-oauth
```

Approving an input lets the application receive it. These two arrive empty and give no network access until you use the commands in [section 8](#8-storage-and-mail). Run the command exactly as printed: it names the newer installer, because an installer from before this option does not pass it on. An approval that names an input the release does not newly declare is refused too.

To return to the revision before the last update, run `bash tools/installer/suite.sh rollback`. It restores the pre-update backup, so changes made since the update are lost. The restore runs with the earlier revision's own installer and Compose files. From source, they are checked out temporarily from this Git checkout, so that revision must still be in it. From a release, the earlier release's installer is unpacked from the copy kept in `FP_HOME/installers`, beside the current installer, and you use it afterwards. Rollback checks the backup, that revision and its images before it stops anything. If a check fails, the updated installation keeps running unchanged. A publisher key that was revoked since stays revoked, and rollback refuses to return to a release signed with one ([docs/release-keys.md](docs/release-keys.md#rollback-and-revoked-keys)). Keep the earlier images on the host until you no longer need to roll back; `docker image prune` would remove them.

## 11. Certificates and enrollment renewal

**Certificates** are valid for 90 days. Every `update` renews them. Every `start` and `restore` does so if one of them has expired or expires within 35 days. A suite that keeps running does not renew them by itself: a service reads its certificate only when it starts, so the renewal stops and starts the whole suite. For that, run this command, or let the host run it for you:

```bash
bash tools/installer/suite.sh reissue-certificates
```

It takes a few minutes without service, longer on a slow or busy host. An open application disappears from the page meanwhile, because the Shell cannot verify the member's access. Afterwards, members reload the page and go on in the same session. Accounts, sessions and data stay, and the command needs no network. It renews the certificates of the platform services, PostgreSQL, the object storage, the Gateways and the applications, all at once, so that one renewal is enough for the next 90 days.

To renew them without having to think of it, let the host run it every week at a quiet time. With `--if-due`, it changes nothing until a certificate expires within 35 days. For example, in the crontab of the user who installed FuzzyPeanut, with the paths of your installation:

```
17 3 * * 0 cd /path/to/fuzzypeanut && FP_HOME=/path/to/fp-home bash tools/installer/suite.sh reissue-certificates --if-due
```

The path must be that of the installed release's installer. Change it after each update of a release installation: an installer of another release refuses the command.

Without this line, watch for the warning: from 35 days before the end, the Overview page of the Administrative Shell names the date and the command, and so do `health`, `status`, `start` and `backup`.

If the certificates have already expired, the services refuse each other and browsers refuse both Shells. The same command repairs that. `health` then fails and names it. A backup of any age can be restored with `restore`. `rollback` is different: it uses the installer of the earlier release, and one from before 1.0.0 cannot renew certificates. More than 90 days after such an update, `rollback` therefore refuses and changes nothing.

The installation's certificate authority and the deployment controller's workload CA are valid for a year. The same command renews them, with their existing keys, when they have less than 120 days left. Until the old authority certificate ends, it and the new one verify the same certificates, so nothing is cut off in between, on Docker Compose or on Kubernetes. If the command reports that it renewed the certificate authority, import the new `development-ca.crt` wherever you trusted the old one, before the date it names. The certificates of your own mail, storage and identity servers are yours to renew. So is a certificate that you put in place of one of the installation's: it is not changed, and the commands above warn from 35 days before it ends.

**Controller keys.** The deployment controller holds two more keys in `FP_HOME/runtime/controller`:

- `input-key.der` opens the secrets an administrator enters when installing a plugin. To replace it, make sure no plugin installation is in progress (a secret sealed to the old key cannot be opened, and that installation fails with `INPUT_REQUIRED`). On Docker Compose, run `suite.sh stop`, delete the file and run `suite.sh start`: `start` generates a new key and gives its public half to the Administrative Shell. Secrets already delivered to applications are not affected. With `FP_TARGET=helm`, `start` does not yet replace a deleted key.
- `database-key` derives the database passwords of plugins on `FP_TARGET=helm`; Compose does not use it. Do not replace it while any plugin with a database is installed on Kubernetes: every derived password would change and those plugins would lose their database. Rotating it in place is not supported yet.

**Enrollment invitation.** If the first invitation expired before anyone enrolled:

```bash
bash tools/installer/suite.sh renew-enrollment
```

Identity refuses renewal while an invitation is still active or once the administrator has enrolled. After that, administrators issue invitations under **Accounts**.

### Recovering the first administrator

If the first administrator loses their authenticator, recovery codes and passkeys, or any of them may be exposed, and they cannot replace the authenticator themselves under **Account → Local credentials**:

1. **Verify the owner independently.** Confirm in person, or over a channel you already trust, that the request comes from the account's owner. The command below gives whoever receives its invitation full administrator access.
2. On the server, run:

   ```bash
   bash tools/installer/suite.sh recover-administrator
   ```

   In one step this revokes every session of the account and retires its password, authenticator, recovery codes and passkeys. It then prints a single-use recovery invitation that expires after one hour. The account itself is kept, with its organization membership, data and permissions.
3. Give the owner the invitation privately. They open the Administrative Shell, choose **Use an enrollment invitation**, and set a new password and authenticator, as in [section 5](#5-enroll-the-first-administrator). They must confirm a code from the new authenticator, and they receive new recovery codes.

If the invitation expires, or the command is interrupted, run it again: it leaves the account contained and issues a fresh invitation. Identity's operator journal and fp_auth's credential events record the recovery, its acceptance and the retired credentials. They hold no secrets.

## 12. Troubleshooting

| Symptom | Check |
| --- | --- |
| `Docker must use the containerd image store` | Enable it as in [section 2](#2-prerequisites) and restart Docker. |
| `Building images requires the Docker buildx plugin` | Install the `docker-buildx-plugin` package. |
| `all predefined address pools have been fully subnetted` | Free unused Docker networks you own, or set `FP_COMPOSE_OVERRIDE` with explicit subnets and `FP_MAIL_SUBNET`/`FP_CALENDAR_SUBNET`. |
| Build killed or very slow | Lower `FP_CARGO_JOBS`, then rerun `install`; it resumes. |
| An application did not reconcile or become ready | The installer prints the workload image and logs. Run `status`, then rerun `install` or `start`. |
| `start`, `update`, `restore` or `rollback` ends with `these applications are not running` (exit status 75) | The data is in place and the other applications run. Run the `start` command that the message names, and do not repeat the restore or rollback. After a rollback it is the earlier version's own installer. |
| `Still being set up, so not running yet` | Nothing to do. The controller goes on with the set-up; `health` shows when it is done. |
| `Waiting for input, so not running` | The plugin asks for something that `start` cannot supply, so the command succeeds without it. `INPUT_REQUIRED`: a secret is missing or can no longer be opened. Uninstall the plugin in the Administrative Shell, keep its data, and install it again with every requested secret. `EGRESS_BINDING_REQUIRED`: add an operator network profile with the name that the plugin requests. For AI, that is `outside-access model-servers FILE` ([section 8](#access-to-servers-outside)). |
| `these applications could not be set up` (exit status 75) | `DATABASE_PROVISIONING_FAILED` or `MIGRATION_FAILED`: the controller tries again by itself, and its log has the reason. Uninstall the plugin in the Administrative Shell if it keeps failing. |
| Browser certificate warning | Confirm `development-ca.crt` is trusted in this browser profile and run `health` for expiry. |
| Authenticator code rejected | Wait for the next code; each is accepted once across both Shells. Check the machine clock. |
| Too many attempts at sign-in | Wait a minute. If it comes back without mistyped passwords, see [Clients that share one address](#clients-that-share-one-address). |
| Invitation rejected | It expires after one hour. Run `renew-enrollment`, or `recover-administrator` for a recovery invitation. |
| An application is missing from navigation | Run `status`. A stopped workload or an unreconciled restart removes its route until `start`. |

## 13. Removal and data retention

```bash
bash tools/installer/suite.sh remove                 # remove containers; keep volumes and FP_HOME
bash tools/installer/suite.sh remove --delete-data   # also delete the volumes and FP_HOME permanently
```

`remove` touches only this installation's Compose project and the application containers it started. `--delete-data` destroys accounts, data and keys; make a backup first. Within the platform, uninstalling an application keeps its data by default.

### Removing one organization's data for good

**Remove one application at a time: finish all steps for it, up to the receipt in step 7, before you disable, uninstall or install another one in this organization.** The Registry offers a removal only while that uninstallation is the last change to the organization's applications. In the wrong order the data stays, and you have to install the application again, uninstall it again, and go on from there.

If the installation serves only one organization, use `remove --delete-data` above. This section is for an organization that leaves an installation which others go on using. The installer runs applications for one organization only; a second one needs a deployment controller of its own, which you must have set up yourself. It is work for the operator with access to the databases. There is no single command for it, and **it cannot be undone**. The procedure is tested with all seven applications on Docker Compose, also for the last organization. It is not tested on Kubernetes. Try it on a test installation first.

It works for an application from the release whose repository contains `maintenance/purge.sql`. Mail refuses an organization that ever hosted mail, or that had an administrator who changed the server's hosting settings.

**Before you start**

1. Let the members export what they want to keep.
2. Make a [backup](#10-backup-and-restoration). It is the only way back.
3. Decide who confirms the removal. One person confirms it in the Administrative Shell, and the owner of the data approves it again in the application's database.

**Order.** Remove an application only after the ones that need it: Calendar before Contacts, and the three editors before Files.

**For each application**

1. Wait some minutes after the organization's last change, so that the application delivers its audit records to the platform. What is not delivered is deleted with the rest. For Calendar, its guide says how to check it; Documents, Spreadsheets and Presentations print a warning later if records were lost.
2. In the Administrative Shell, disable the application for the organization and uninstall it. Its data is kept at first.
3. Prepare the application's database once, as its guide says: apply `maintenance/purge.sql` from the application's repository, at the commit that `compat/suite.json` names, and create a separate maintenance login. The guides: [Calendar](https://github.com/fuzzypeanut/calendar/blob/main/maintenance/README.md), [Contacts](https://github.com/fuzzypeanut/contacts/blob/main/maintenance/README.md), [Mail](https://github.com/fuzzypeanut/mail/blob/main/maintenance/README.md), [Documents](https://github.com/fuzzypeanut/documents/blob/main/maintenance/README.md), [Spreadsheets](https://github.com/fuzzypeanut/spreadsheets/blob/main/maintenance/README.md), [Presentations](https://github.com/fuzzypeanut/presentations/blob/main/maintenance/README.md), [Files](https://github.com/fuzzypeanut/files/blob/main/maintenance/README.md).
4. Register the organization's data and the key for the receipt, as the [guide for data owners](components/deploy/data-owner/README.md#operator-sequence) says.
5. In **Manage plugins**, find the application under the retained data, choose **Review purge**, compare the organization and the application, and confirm. The confirmation is valid for ten minutes.
6. The data owner approves the same plan in the application's database and runs `components/deploy/data-owner/purge.sh`. It deletes all rows of the organization or none.

   **Files** also has content outside the database. The first run deletes the rows, says how many contents still wait, and signs nothing. Then run the command `remove-content` of the Files image, as its guide says, and run `purge.sh` again when it reports `"left":0`. Files need not be running, so this also works for the last organization.
7. Hand the signed receipt to the Registry with `catalog purge complete`. Only then is the removal recorded as done.

`purge.sh` stops without deleting anything if a member of another organization is saving something at that moment. Run it again. Also run it again if it is interrupted or only its receipt is lost: it does not delete a second time. If the confirmation has expired, start again at step 5. A later installation of the application starts empty.

When no other organization uses the application or has kept its data, the deployment controller then also deletes the application's database.

**What stays**

- **Backups.** They still hold the data. Delete them when you no longer need them. If you restore one, the data is back: remove it again before members use the installation.
- **The platform's audit log**, with the records that the applications sent to it.
- **The organization itself**, with its memberships, groups, permissions and platform settings. There is no command that removes it.
- **The accounts of the members** and their sign-in. An account can belong to several organizations.
- **Records of the whole server**: server settings, and in some applications who changed them. That can name an administrator of the removed organization.
- **Copies elsewhere:** messages on the members' mail servers, what phones and computers have synchronized, drafts in the members' browsers, and versions or copies that your external storage keeps by its own rules.
- Traces on the disk. The database deletes the rows; it does not overwrite the disk.

## 14. Kubernetes and Helm

`FP_TARGET=helm` installs the same complete suite on a single-node Kubernetes cluster on this host, such as K3s. The stages, configuration, signing and the installation of the seven applications from the local source are the same as with Compose; only the runtime differs:

- The platform runs from the [suite chart](components/deploy/helm/suite) in the `fuzzypeanut-system` namespace. Each service reads its private files from a Secret the installer creates from `FP_HOME/runtime`.
- The applications run in `fp-workloads` through the deployment controller's Kubernetes adapter. Both namespaces enforce the Restricted Pod Security Standard, and the controller's [admission policy](components/deployment-controller/kubernetes/connected-admission.yaml) applies to the workload namespace.
- Each application runs as one instance. The controller creates no more, the admission policy refuses a workload with another number, and there is no setting for it. Do not scale the applications by hand: Documents, Spreadsheets and Presentations each let PostgreSQL build one large content at a time, and the largest workbook can take about 1,170 MiB there. PostgreSQL's limit of 2560 MiB is fixed in the chart and meant for one instance of each ([Limits](docs/limits.md#memory-of-the-database)).
- The controller can create and remove workloads, but it can read no Secret. It enrolls each workload into a credential Secret of its own and gives it egress to DNS, PostgreSQL, Authorization and Audit only. Files may also reach the bundled object storage. The secrets it generates, such as Mail's sealing key, live only in its `fp-generated-*` Secrets, so `backup` saves them, with the package store, and `restore` writes them back.
- The fetcher reads local sources from the `sources` volume claim, a copy of `FP_HOME/runtime/sources`. To offer another local directory source, put it in `FP_HOME/runtime/sources/NAME` as on Compose, then run `suite.sh sync-sources`; the Administrative Shell then adds it as `file:///sources/NAME/`.
- The kubelet runs each application by the digest reference its signed release approves. From a clone, the installer loads this checkout's images into the node and names each under that reference. From a published release ([section 3](#from-a-published-development-release)), it loads the verified platform, infrastructure, helper and application images under the exact references `suite.json` and the source index name, and the chart runs the platform by those references; a node image already holding other content under one of those names is replaced. A plugin from another source needs its image in the node or in a registry mirror the node uses.

Requirements:
- Everything from [Prerequisites](#2-prerequisites) except the Compose plugin. From a clone, Docker still builds the images; a published release needs neither `git` nor buildx.
- `kubectl` and `helm` on the PATH, with cluster-administrator access through the current context of `KUBECONFIG` (absolute paths), or the context named by `FP_KUBE_CONTEXT`. The installer creates two namespaces and a ValidatingAdmissionPolicy, so the cluster needs Kubernetes 1.30 or later.
- The node's containerd client, which receives the locally built images. The default is `k3s ctr`. Set `FP_CTR`, for example `FP_CTR="sudo k3s ctr"`.
- `FP_POD_CIDR`, the cluster's Pod address block, if it differs from the K3s default `10.42.0.0/16`. Files' object-storage egress is limited to port 7070 within it.

```bash
FP_TARGET=helm bash tools/installer/suite.sh install
bash tools/installer/suite.sh forward    # keep running; serves both Shells on 127.0.0.1
```

`stop` and `start` remove and recreate the application workloads, and the controller enrolls each with new keys. The controller binds each new key to its application in Authorization, so the sharing directory admits it at once; the same holds when an application is upgraded, rolled back or re-enabled in the Administrative Shell.

With the default loopback `FP_BIND`, the Shells' Services stay private to the cluster. `suite.sh forward` serves them at the usual addresses until you stop it. With any other `FP_BIND`, they are LoadBalancer Services on `FP_APP_PORT` and `FP_ADMIN_PORT`; on K3s this needs its service load balancer. Every other command works as on Compose (start, stop, status, health, update, rollback, backup, restore, remove, renew-enrollment and recover-administrator). The target is fixed by the first install.

The installation is bound to the cluster it was installed on. `install` records an installation identifier, the kubeconfig and context, and the cluster's API server and `kube-system` namespace UID in `FP_HOME/cluster`, which backups leave out. Every later command uses only that kubeconfig and context, whatever the current context is, and stops before changing anything if the context now reaches another API server or cluster. To move an installation to another cluster, restore its backup into an empty `FP_HOME` there.

Everything the installation creates carries the label `fuzzypeanut.io/installation` with its identifier: the release's kept volume claims and the `fp-workloads` namespace, the installer's Secrets, egress policies and operator Pods, and the controller's workloads, Services and policies. `update`, `restore`, `rollback` and `remove` delete only objects with this label, and only after confirming that the `fuzzypeanut` release belongs to this installation. `remove --delete-data` deletes a namespace only if this installation created it and nothing else is left in it, and the admission policy only if this installation created it and no connected-workload namespace remains. It reports any namespace it kept. A namespace that already existed is used but never labelled or deleted.

For a source checkout, `rollback` temporarily checks out the earlier revision's installer and chart from Git. For a release installation it uses the earlier installer kept in `FP_HOME/installers` and the verified plan and application index in the backup.

`mail-servers` works on Helm too. A Kubernetes egress policy admits address blocks, not host names, so on Helm each server in the file also names its `network`. The command records the approved networks in `FP_HOME/state`, and the chart's `fp-egress-profile-mail-destinations` policy then lets Mail reach each server's IMAP and SMTP ports on its network, and nothing else. Every later `install`, `update` and `restore` keeps the policy; a `rollback` to a revision from before Helm supported `mail-servers` drops it. Mail still connects only to the host names in the file, so the names must resolve to addresses in those networks from inside the cluster. Public mail hosts (`outside-access mail-public-hosts on`) work as on Compose.

`files-external-storage` works on Helm too. With `outside-access files-external-storage on` the chart's `fp-egress-profile-files-external-storage` policy lets Files reach public addresses on port 443. The chart can also admit destinations on your own network (`filesExternalStorage.privateCidrs` and `privatePorts`, default 443 and 9000), but `suite.sh` does not set these values yet, so with `suite.sh` on Helm external storage must be a public service.

With `outside-access calendar-subscriptions` the chart's `fp-egress-profile-calendar-subscriptions` policy lets Calendar reach exactly the addresses and ports of the named servers. With `outside-access model-servers`, `fp-egress-profile-model-servers` does the same for the AI plugin, and admits public IPv4 addresses on port 443 if you allowed public hosts.

## 15. The private development deployment

`components/deploy/owner-dev.sh` operates the maintainers' long-running development workspace on ports 18443 and 18444. It predates the suite installer and drives some steps manually. See [components/deploy/owner-dev.md](components/deploy/owner-dev.md). New installations should use `tools/installer/suite.sh`.

## 16. Development versus future production installation

| | Development preview (today) | Production installation (future) |
| --- | --- | --- |
| Install | `suite.sh` source build on Docker Compose | Released images, guided installer, supported Helm release, appliance image |
| Certificates | Local CA | Real certificates and DNS |
| Publisher identity | Local key generated per installation | Release signing keys and published trust roots |
| Mail | No outbound access unless enabled; no OAuth | Approved real providers |
| Upgrade | Not yet automated | Qualified upgrade and rollback |
| Status | Functional preview | Blocked pending security, accessibility, recovery and release qualification |
