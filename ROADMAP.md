# Roadmap

FuzzyPeanut is a functional development preview, and production release is blocked. This page summarizes where the project is going. The detailed, binding plan is in [docs/roadmap.md](docs/roadmap.md), and the individual requirements are in [prds/](prds/README.md). Nothing here is a release date or a commitment of readiness.

## Done (development preview)

- Rust platform core: identity, native credentials with TOTP, recovery codes and passkeys, OIDC federation, authorization with groups, audit, Gateway, Registry and deployment controller.
- Signed application packages with per-organization approval, execution fencing, retained uninstall and purge, on Compose and Kubernetes.
- Application and Administrative Shells, the shared design system, and Rust, Python and TypeScript SDKs.
- Seven native applications in one workspace: Contacts, Calendar, Mail, Documents, Spreadsheets, Presentations and Files.
- Cross-application features: recipient suggestions from Contacts, and calendar invitations through Mail.
- Files, Mail and Office interoperability: Office items in Files folders, attachments from Files and copies of Office items in Mail, and saving attachments to Files. Copies use each application's native format ([details](README.md#how-the-applications-work-together)).
- Public styling SDK (pre-release CSS 0.3) with portable themes for applications built with any framework, adopted by all seven applications.
- Unified-workspace usability refinements and recipient pickers for sharing.
- Hierarchical application navigation (Office applications grouped under Files) and a suite-wide visual remediation, including a schedule-first Calendar.

## In progress

- **Cross-application follow-ups.** Standard Office formats (DOCX, XLSX, PPTX, PDF) in attachments once each passes fidelity and permission checks; picking up a provider installed after its consumer ([requirement](prds/Done/optional-capability-rebinding.md)); resuming transfers after a page reload; and investigating Gateway failure responses after a completed write.
- **Restricted Kubernetes qualification** of the Valkey default cache, the full transfer, mailbox and restart scenarios, and the visual and navigation release.

## Next: towards a release candidate

- Security review and resolution of the open findings.
- Accessibility, including a manual screen-reader review.
- Whole-installation backup and recovery, and upgrade rehearsal.
- Release signing identity and published trust roots for the `org.fuzzypeanut` namespace, replacing each installation's local development publisher key.
- ARM64 qualification and measured hardware requirements.
- Mail OAuth for public providers, and interoperability testing with real IMAP, CalDAV and CardDAV clients.
- A reproducible one-step installation of the complete suite ([PRD](prds/Todo/0051-installation-complete-suite.md)), as a high priority.

## Later

- **Household adoption.** A guided installer, an offline installation path and an appliance image for inexpensive hardware.
- **More native applications.** Notes, Wiki, Tasks, Projects, Chat, Photos, Forms, Whiteboard and PDF.
- **Files.** WebDAV, desktop sync, media previews and alternative storage providers.
- **Calendar.** Room and equipment booking.
- **Integrated mail hosting** for your own domains, alongside external providers and never required ([PRD](prds/Todo/0058-integrated-mail-hosting.md)). The project will dogfood the full suite, mail included, at `fuzzypeanut.org` once the production gates allow public exposure.
- **Optional AI.** Local-first inference with explicit opt-in. Ordinary workflows never depend on it.
- **Ecosystem.** Plugin developer tooling and independent plugin repositories, with no central marketplace requirement.
