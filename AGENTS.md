# FuzzyPeanut engineering instructions

Read CHARTER.md, SPECIFICATION.md, docs/review-amendments.md, docs/decisions.md, docs/roadmap.md, docs/handoff.md, STATUS.md and the active PRD before changing code. The product specification is binding except where the explicit amendments supersede it. Existing architecture, security, contracts, design and manifest documents are proposals to reconcile, not evidence of implementation. Do not access or modify the archived v1 or Craft Anything workspace.

- Native plugin-driven groupware platform; never wrap complete third-party end-user applications. Use mature infrastructure and libraries, not reinvented authentication or cryptography. PRD 0058 has two mail hosting engines behind one interface: Engine A runs pinned Postfix, Dovecot CE/Pigeonhole and Rspamd containers configured only by Mail, and Engine B is the owner-directed exception to preferring complete third-party mail server daemons, an independent Rust implementation that replaces Engine A part by part. This exception changes no security, licensing, settings, dependency or production gates.
- Rust-first core backend. Implement PRD 0002 directly in Rust and preserve the superseded Python prototype in Git. Plugins may use any conforming backend language. Use Svelte/TypeScript/Vite for the first-party frontend. PostgreSQL, RabbitMQ, cache under ADR 010, S3-compatible storage and Rust/WASM for justified editing engines remain in scope. No React. Docker Compose and Helm are mandatory peers.
- Under PRD 0052, first-party applications and fp-auth are standalone plugins/providers, not core source. After extraction, implement changes only in the authoritative repository; never mirror them into `components/`. Prioritize deleting frozen copies once standalone artifact installation is verified. Core owns shared contracts, infrastructure, plugin lifecycle and integration qualification, not application implementations. Preserve verified provider bootstrap and all release/security gates.
- Independent component build, release, test, data ownership and public contracts. No cross-component internal imports, cross-service SQL, hardcoded application registration or arbitrary gateway destinations.
- All development and test tooling runs in containers. Use workspace-write sandbox and request approval for specific Docker commands as needed. Never bypass host permissions, mount the Docker socket into web services, or disable the sandbox globally. Do not touch unrelated host containers or volumes.
- **Repository layout.** FuzzyPeanut spans several repositories. Each one's primary checkout is a sibling directory named after its GitHub repository, under one parent directory (here `~/Projects/fuzzypeanut/`): `fuzzypeanut` (this platform repository), `files`, `contacts`, `calendar`, `mail`, `fp-auth` and `plugin-template-{rust,typescript,python}`. Task worktrees go in `worktrees/` under that same parent directory.
- **One worktree per task.** Do every task (PRD, fix, review fix-up, docs change) in its own Git worktree on its own branch, created from freshly fetched `origin/main`: `git fetch origin && git worktree add -b <branch> ../worktrees/<repo>-<topic> origin/main`, run from that repository's primary checkout. Never switch branches, commit or edit in a primary checkout; it stays on `main` for reading, and several sessions may share it. To continue an existing branch, add a worktree for it, then check its log against `origin` before editing, because another session may have pushed. Remove the worktree with `git worktree remove` once its branch is merged or abandoned.
- Inspect the repository tree and Git status before changes. Preserve unrelated changes; no destructive Git operations, publishing, pushing or merging without authorization. Write measurable acceptance criteria and a traceability matrix before implementing each PRD.
- Separate implementation, verification and release gates. Missing infrastructure blocks verification, not independent code authoring. Unresolved decisions block only dependent work. Never claim unrun checks passed. Do not circumvent genuine security prerequisites.
- No fake API responses, placeholder controls presented as features, skipped tests masquerading as passes or silent scope reductions. Tests may use clearly identified fixtures and mocks; production may not substitute them for real functionality.
- Maintain STATUS.md, ADRs, PRDs, evidence and exact test commands/results. Report blockers and remaining work. Keep context focused on the active PRD, not repeated full-repository dumps.
- Use the integrated Phase 0 baseline and the active PRD. Record owner-directed decisions and qualification evidence separately. Request approval for unresolved decisions before dependent implementation. Do not stop merely because a later phase has an unresolved decision.

- License original work under Apache-2.0. Prefer permissively licensed dependencies; strong-copyleft, source-available or undeclared licenses must not ship in first-party artifacts. Document exceptions under docs/licenses/ and regenerate the inventory.
- Apply ADR 009 provider-independent capability contracts and bundled self-contained defaults. Provider plugins require explicit admission and conformance. PostgreSQL and Compose/Helm remain mandatory; keep vendor dependencies in capability implementations.
- Apply ADR 011 to AI-aware contracts. Keep ordinary workflows independent of inference. Enforce data minimization, outbound policy and tool authorization outside the model. Use the versioned platform AI interfaces instead of vendor SDKs in applications.


## Engineering Simplicity — KISS

Always prefer the simplest implementation that satisfies the documented functional, security and operational requirements.

- Prefer a static executable over an operating system userspace.
- Prefer a mature library over a custom implementation. The PRD 0058 Engine B exception applies to complete reference mail daemons, not appropriate vetted libraries.
- Prefer an existing standard over a proprietary protocol.
- Prefer a generic protocol wrapper over numerous vendor-specific adapters.
- Prefer shared infrastructure over duplicated infrastructure.
- Prefer direct, typed contracts over unnecessary abstraction layers.
- Prefer PostgreSQL search over a dedicated search cluster until requirements justify otherwise.
- Prefer lightweight private networking over a mandatory service mesh.
- Prefer configuration over additional code.
- Prefer secure defaults over requiring administrator expertise.

Every additional dependency, container, abstraction layer and infrastructure service must justify its existence.

Do not engineer solutions for hypothetical scale or functionality that has no current requirement.

Extensibility does not require preimplementing every possible extension.

Simplicity must not compromise security, correctness, data integrity or established application boundaries.

When two approaches satisfy the same requirements, prefer the one with fewer moving parts, lower resource consumption and lower maintenance burden.

Complexity must be earned, not assumed.

## Runtime Packaging

- Default first-party Rust services to statically linked musl release binaries in scratch runtime images.
- Use multi-stage builds. Compilers, build tools and general-purpose Linux userspace belong in build stages, not runtime images.
- Include only necessary runtime assets, certificates and license notices.
- Require documented justification for larger runtime base images.
- Produce AMD64 and ARM64 artifacts with applicable verification.
- Audit statically linked dependencies as well as container contents.

## Execution Discipline

- Prefer working software over additional planning documents once requirements are established.
- Do not reopen approved architectural decisions without material new evidence.
- Do not request owner approval for routine, reversible implementation decisions.
- Do not create an ADR for ordinary engineering choices.
- Do not introduce migration tooling for superseded, unreleased prototypes.
- Do not implement hypothetical future functionality merely because the architecture permits it.
- Keep documentation proportional to the complexity and risk of the implementation.

## Product Focus

The native productivity suite is the product. The platform, SDKs, provider abstractions, deployment tooling and AI capabilities exist to support and extend it.

Prioritize delivering genuinely useful native applications.

Experimental frameworks, alternative providers, hardware optimization aspirations and advanced integrations MUST NOT indefinitely delay core productivity functionality.

Aim for inexpensive household hardware, including Raspberry Pi-class systems, without compromising security, reliability or functionality.

Build for the household. Accommodate the enterprise.