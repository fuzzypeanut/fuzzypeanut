# PRD 0047 — Files storage and administration follow-ups

Status: **Not started.** The owner recorded these requirements when approving Files integration on 2026-12-07. The [Files PRD](../Done/0013-files-native.md) holds the shared context, storage decision and transfer design. Authorized search across shared items is done (Files capabilities C-2). WebDAV, desktop sync and external providers are [PRD 0048](0048-files-interoperability.md). Production qualification is in [PRD 0061](0061-foundation-release-qualification.md).

## Requirements

- **Browser-based quota administration** (required administrative follow-up). It needs a separately permissioned administrative route or capability. Until then operators use `fp-files quota`.
- **Storage object consolidation** into complete objects or storage-native multipart uploads, behind the content-store interface, without raising the Gateway request limit.
- **Local filesystem storage support** (deployment contract for an isolated writable storage location).
- **Media previews:** audio, video and PDF (Gateway or CSP review).
