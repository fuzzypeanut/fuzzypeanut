<p align="center">
  <img src="logo.png" alt="FuzzyPeanut logo" width="160">
</p>

<h1 align="center">FuzzyPeanut</h1>

<p align="center">
  <strong>Self-hosted groupware in a box: mail, calendar, contacts, files and office apps you run yourself.</strong>
</p>

<p align="center">
  <em>Version 1.0.0 for Linux AMD64, with Docker Compose or Kubernetes.</em>
</p>

---

FuzzyPeanut is a native, self-hosted alternative to Google Workspace and Microsoft 365. It is built to be easy for a household to run and has an architecture that can grow into enterprise use. Every application is written for FuzzyPeanut and shares one sign-in, one workspace, one permission model and one design system. It is not a bundle of unrelated open-source applications behind a common menu.

This repository holds a complete rewrite of the project. The earlier FuzzyPeanut repositories (`shell`, `sdk`, `auth`, `deploy` and `module-*`) belonged to an obsolete design and have been retired.

## Project status

**1.0.0 is the first stable release.** What it holds and what it cannot do yet is in the [release notes](docs/releases/1.0.0-notes.md) and the [limits](docs/limits.md).

- Seven native applications run together in one signed-in workspace, and their main workflows are verified by automated browser and service tests.
- The applications work together through optional, versioned capabilities. Files shows Documents, Spreadsheets and Presentations items in its folders. Mail attaches files and Office copies and saves attachments to Files. See [How the applications work together](#how-the-applications-work-together).
- Each application is signed and installed through the platform's own registry and deployment controller, so applications are not hard-coded into the platform.
- One command installs it on one Linux machine ([INSTALL.md](INSTALL.md)). Keep it on a trusted private network. Its certificates come from its own certificate authority.
- Still open: a security review by a person, a review with screen readers, the open findings in images of other projects, more complete Office formats, and ARM64. See [Current limitations](#current-limitations). Make backups, and keep a copy of them on another machine.

## Screenshots

These come from the real workspace and its test environments. All data shown is synthetic.

| | |
| --- | --- |
| ![Mail in the unified workspace, dark theme](docs/evidence/owner-dev/workspace-integration/unified-mail-dark.png) | ![Files sharing dialog](docs/evidence/files/owner-dev/files-share.png) |
| **Mail**: accounts and folders, dark theme | **Files**: sharing a folder with a group |
| ![Spreadsheets editor](docs/evidence/spreadsheets/restricted-k3s/populated-editor-light.png) | ![Documents library](docs/evidence/documents/library-visual-review/desktop-light-populated.png) |
| **Spreadsheets**: a calculated ledger | **Documents**: library with starring and sharing |
| ![Calendar week view](docs/evidence/suite-visual-rollout/calendar-1440-light.png) | ![Contacts profile](docs/evidence/prd-0005/contacts-profiles/profile-desktop.png) |
| **Calendar**: week view, with Office apps grouped under Files in navigation | **Contacts**: address books, groups and profiles |

## Applications

Each of the seven applications owns its own database and signed package. The versions are those of the source that this commit pins in [`compat/suite.json`](compat/suite.json). The packages of the first stable release have version 1.0.0.

| Application | What works today | Not yet done |
| --- | --- | --- |
| **Contacts** (`1.0.0-dev.35`) | Personal and organization-shared address books, groups, labels, photos, bulk actions, CSV and vCard import/export with guided mapping, duplicate merge, CardDAV for connected devices, and recipient suggestions for Mail and Calendar | Direct imports from Google and Microsoft, and phones, are not tried with the real services and programs |
| **Calendar** (`1.0.0-dev.28`) | A schedule-first workspace with event creation up front, an invitations panel with pending responses, day, week, month and agenda views, multiple calendars, recurrence, search, individual and group sharing, rooms and equipment, event privacy, ICS import/export, subscriptions, CalDAV devices, and email invitations and replies sent through Mail | Broad client interoperability qualification |
| **Mail** (`1.0.0-dev.18`) | A native client for your **existing** IMAP/SMTP provider: multiple accounts, conversations, full-text search, sanitized HTML with remote images blocked, rich compose, drafts, undo and scheduled send, rules, labels, snooze, and shared mailboxes. Attach files from Files and copies of Documents, Spreadsheets and Presentations items, and save received attachments to Files. | OAuth sign-in for public providers; public-provider interoperability testing. Mail hosting for your own domain is planned as an option ([PRD](prds/Todo/0058-integrated-mail-hosting.md)). |
| **Documents** (`1.0.0-dev.30`) | Rich-text editor, concurrent editing, suggesting mode with review, comments, version history, sharing, DOCX and ODT import/export within a tested subset, and PDF download. Documents can be created from and linked into Files folders. | Complete Office fidelity, advanced layout and pagination |
| **Spreadsheets** (`1.0.0-dev.25`) | Formula engine, large-sheet loading, XLSX and CSV interchange, charts, sharing, cell and range comments, live co-editing, and recovery copies. Workbooks can be created from and linked into Files folders. | Broader formula and Office compatibility; sustained high-volume workloads |
| **Presentations** (`1.0.0-dev.21`) | Slide editor and presenter, PPTX and ODP import/export, PDF export, sharing, comments and revision history. Decks can be created from and linked into Files folders. | Complete Office fidelity |
| **Files** (`1.0.0-dev.20`) | Folders, resumable verified uploads, previews, trash, favorites, search including items shared with you, storage limits that administrators set in the browser, sharing with people and groups, WebDAV, Shared with me, version history and restore, and folder ZIP downloads. Office items appear in folders as links. Content is stored in S3-compatible storage. | Desktop sync; WebDAV is not tried with Windows, macOS and GNOME |

The platform beneath them provides:

- **Sign-in and accounts.** Passwords, authenticator apps (TOTP), recovery codes and passkeys. Federation with an external OpenID Connect provider has been tested.
- **Organizations and permissions.** Organizations, members, groups, per-application permission rules, and an append-only audit log.
- **The Shell.** The web workspace that hosts applications, with an administrative Shell on a separate hostname. Applications can declare a navigation parent in their signed manifest; Documents, Spreadsheets and Presentations appear under Files. The declaration affects only navigation, never permissions or capabilities.
- **Registry and deployment controller.** These admit signed application packages, fence each deployment and withdraw access immediately.

## How the applications work together

Applications cooperate only through optional capability contracts published in this repository ([Files capabilities](prds/Done/files-capabilities.md)). Each application keeps its own data and remains usable when the others are not installed. Every request uses the signed-in member's own access, and content moves through their browser in verified chunks.

| From | To | What you can do |
| --- | --- | --- |
| Documents, Spreadsheets, Presentations | Files | Create an Office item from a Files folder, or link an existing one into a folder, then open it in its editor |
| Files | Mail | Attach a stored file to a message |
| Documents, Spreadsheets, Presentations | Mail | Attach a copy of a document, workbook or deck, directly or through its Files link |
| Mail | Files | Save a received attachment to a Files folder |
| Contacts | Mail, Calendar | Recipient suggestions |
| Mail | Calendar | Calendar sends invitations and receives replies through Mail |

**Office copies use each application's own format.** An attachment or copy made through these capabilities is exported in the provider's native, editable format, up to 8 MiB:

| Application | Format sent | File type |
| --- | --- | --- |
| Documents | `.fpdoc` | `application/vnd.fuzzypeanut.document+json` |
| Spreadsheets | `.json` | `application/json` |
| Presentations | `.fpslides` | `application/json` |

These are FuzzyPeanut formats. Recipients who do not use FuzzyPeanut receive a JSON file, not a Word, Excel or PowerPoint file. To send DOCX, ODT, XLSX, CSV, PPTX, ODP or PDF, export the file from the editor, then attach it like any other file. Offering standard formats through the capabilities is planned, after each format passes fidelity, permission and interoperability checks.

**Access is always rechecked.** A Files folder shared with someone does not give them access to the Office items linked inside it. Until the owning application confirms that the viewer may open an item, Files shows only a neutral name such as "Linked document", never its title. When access is withdrawn, the next request fails, including the next chunk of a copy in progress, and Mail keeps no partial attachment. Sending a copy grants the recipient no access to the original.

**Current limits:**

- A transfer interrupted by reloading the page is cancelled, not resumed.
- Under some conditions the Gateway can report a failure after a send or save has actually succeeded. Mail checks the outcome and tells you when it cannot confirm it. Sending the same draft again never sends it twice.

## Vision

- **You own your data.** It lives on your hardware, in your databases, and stays portable.
- **Privacy by default.** Ordinary workflows never contact third-party services, require telemetry or need a cloud account. Outbound network access is denied unless an operator approves it.
- **Consumer-grade usability.** A household should never need to learn about databases, message brokers or container orchestration.
- **Enterprise-capable architecture.** Separate service boundaries, per-application data ownership, signed packages, audit and a Kubernetes deployment path.
- **Native applications.** The productivity suite is the product. The platform exists to serve it.
- **An open plugin ecosystem.** Third parties can build, sign, distribute and sell applications in any backend language and with any frontend framework, as long as they follow the public contracts.
- **No mandatory subscriptions or marketplace.** The core suite stays free to use. Plugin sources are independent, and no central store is required.
- **Replaceable infrastructure.** Storage, identity, mail transport and other providers sit behind versioned capability contracts.

## Quick start

On a Linux AMD64 machine with Docker, one command installs the platform and all seven applications:

```bash
curl -fsSL https://fuzzypeanut.github.io/fuzzypeanut/stable/install.sh | bash
```

Read [INSTALL.md](INSTALL.md) first: it has the requirements, the way to check the download, and the installation from source. To build or test the code, see the [developer guide](docs/developer-guide.md). A guided household installer and an offline appliance image are on the [roadmap](ROADMAP.md).

## System requirements

These are the tested environments:

- Linux on **AMD64**. [ARM64 builds and qualification are paused until stable 1.0](https://github.com/fuzzypeanut/fuzzypeanut/issues/246).
- Docker Engine 28 or later with the Compose v2 plugin, run by a user who can use Docker.
- Or Kubernetes with one node and Helm. The tests use disposable K3s clusters with the **Restricted** Pod Security Standard.
- A current Chromium- or Firefox-based browser.

Measured memory and disk use is in [INSTALL.md](INSTALL.md#2-prerequisites). Raspberry Pi-class hardware is a design goal, not a qualified target.

## Architecture

```mermaid
flowchart LR
  Browser -->|HTTPS| Shell[Shell / Gateway]
  Shell --> Identity
  Shell --> Auth[fp-auth credentials]
  Shell --> Authorization
  Shell --> Registry
  Shell -->|signed, fenced routes| Apps[Native applications]
  Apps --> Authorization
  Apps --> Audit
  Registry --> Controller[Deployment controller]
  Controller -->|start / stop| Apps
  Apps --> PG[(PostgreSQL: one database per app)]
  Apps -.->|operator-approved egress only| Ext[IMAP/SMTP, S3 storage]
```

- **Rust core.** Identity, fp-auth, Authorization, Audit, Registry, Gateway and the deployment controller are separate Rust services, built as static binaries in minimal images.
- **Applications.** Each one is its own component with its own backend, Svelte/TypeScript frontend module, database migrations, tests and signed package. Applications never share database tables. They cooperate only through versioned, optional capability contracts.
- **Infrastructure.** PostgreSQL, plus S3-compatible object storage for Files. Infrastructure definitions for RabbitMQ, a Valkey cache (Redis-compatible) and OpenTelemetry also exist.
- **Deployment targets.** Docker Compose and Helm are both first-class targets.

Read more in [docs/architecture.md](docs/architecture.md), [docs/contracts.md](docs/contracts.md) and [docs/decisions.md](docs/decisions.md).

## Security and privacy principles

- **Separate trust.** Each service has its own database role, TLS identity and workload key. Browsers never receive storage or database credentials.
- **Deny by default.** Each request is authorized against current permissions, so withdrawn access takes effect on the next request. Applications cannot grant themselves network access. Outbound destinations are approved per application by the operator.
- **Signed applications.** Packages are signed by their publisher and admitted per organization. Executions are fenced, so withdrawing an approval stops the workload.
- **Minimal exposure.** One HTTPS entry point, private internal networks, and no published internal ports.
- **No phoning home.** No telemetry, licensing checks or required external accounts. Optional AI features are designed around local-first inference and explicit opt-in.

Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## Plugin and developer ecosystem

FuzzyPeanut is a platform, and its own applications are built the same way a third party would build one:

- A versioned [plugin manifest](contracts/plugin-manifest.md) and JSON schema.
- Signed packaging and per-organization approval.
- [Rust](components/sdk-rust), [Python](components/sdk-python) and [TypeScript](components/sdk-typescript) SDKs.
- Optional capability contracts published as OpenAPI documents.

A backend may be written in any language. The frontend is a browser module mounted by the Shell and may use any framework. The [design system](components/design-system) publishes a framework-independent public CSS layer (pre-release contract 0.3) with portable light and dark themes, so third-party applications match the workspace. First-party apps use it through Svelte.

Start with the [developer guide](docs/developer-guide.md).

## Deployment options

| Target | State |
| --- | --- |
| Docker Compose on one machine | Supported, with all seven applications. [INSTALL.md](INSTALL.md) |
| Docker Compose: isolated qualification fixtures | Used by every application's signed qualification |
| Kubernetes with one node (Helm, Restricted Pod Security) | Supported, with all seven applications, by the same installer. [INSTALL.md](INSTALL.md#14-kubernetes-and-helm) |
| Household installer, appliance image | Not available. On the roadmap. |

## Current limitations

- **Private networks only.** Public exposure, public DNS and certificates of a public authority are not supported yet.
- **Security review.** AI agents [reviewed the seven applications](docs/security-review-1.0.md). The platform services, such as sign-in and permissions, were read only where an application depends on them. No person has done a security review. The images of other projects, such as PostgreSQL, have [open findings](docs/infrastructure-findings.md).
- **Signing.** The packages of a published release are signed with the project's release key. An installation from source signs them with a key of its own.
- **Office compatibility** is limited to tested subsets of DOCX, ODT, XLSX, CSV, PPTX and ODP, through each editor's own import and export. Copies sent through Files and Mail use FuzzyPeanut's native formats only ([details](#how-the-applications-work-together)).
- **Mail** is currently a client for existing providers. OAuth sign-in for public providers is not implemented yet, and testing used a synthetic mail server. Integrated domain mail hosting is planned and will remain optional.
- **Not tested:** ARM64 hardware, a power failure of the machine, and more members at once than in the tests (six in each of three editors).
- **Accessibility:** automated checks pass, with 6 known findings about the small handles of the ruler in Documents. A manual screen-reader review is open.

## Roadmap

In order of priority:

1. Mail hosting for your own domain, as an option.
2. The reviews and tests that are still [open](#current-limitations), and ARM64.
3. Cross-application follow-ups: standard Office formats in attachments, and resuming transfers after a reload.
4. Build a guided household installer.
5. Add Notes, Wiki, Tasks, Chat, Photos, Forms, Whiteboard and PDF.
6. Optional local-first AI.

See [ROADMAP.md](ROADMAP.md).

## Contributing

Contributions are welcome under the Developer Certificate of Origin: sign off each commit with `git commit -s`. Read [CONTRIBUTING.md](CONTRIBUTING.md) for the container-only workflow, testing expectations and review process.

## Licensing

FuzzyPeanut is free and open-source software under the [Apache License 2.0](LICENSE). Anyone, including individuals, households, nonprofits, governments and businesses of every size, may use, modify and redistribute it, commercially or not. There are no paid editions, enterprise-only features or usage restrictions.

- **Plugins.** Independent plugin developers choose their own licenses, including proprietary ones. The SDKs and contracts are Apache-2.0.
- **Third-party software** keeps its own license. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) and the [license inventory](docs/licenses/README.md).
- **Brand.** The FuzzyPeanut name and logo are not covered by the Apache License. See [TRADEMARKS.md](TRADEMARKS.md).

## Documentation

| Topic | Where |
| --- | --- |
| Install and operate FuzzyPeanut | [INSTALL.md](INSTALL.md) |
| Developer guide | [docs/developer-guide.md](docs/developer-guide.md) |
| Detailed status and evidence | [STATUS.md](STATUS.md) |
| How the public history relates to development | [docs/source-history.md](docs/source-history.md) |
| Product charter and specification | [CHARTER.md](CHARTER.md), [SPECIFICATION.md](SPECIFICATION.md) |
| Architecture, security and decisions | [docs/architecture.md](docs/architecture.md), [docs/security.md](docs/security.md), [docs/decisions.md](docs/decisions.md) |
| Product requirements (PRDs) | [prds/](prds/README.md) |
| Security policy | [SECURITY.md](SECURITY.md) |
| Project domain | `fuzzypeanut.org` (website and project mail not yet operational; use GitHub) |
