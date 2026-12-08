# Historical handoff

FuzzyPeanut v1 failed because an agent integrated complete existing OSS applications behind a shell. It was visually inconsistent and architecturally unsatisfactory. Do not reuse that implementation; it is archived in the owner's icebox.

A greenfield Craft Anything 0.6.1 run created the initial proposal documents but no application. Its app/ build harness expected a runnable application, injected conflicting React/game instructions and repeatedly retried while Docker sandbox access and an overly broad architecture gate blocked progress. The entire experiment is preserved outside this repository; leave it alone.

The current repository is independent of Craft Anything. Owner copied ten engineering files, initialized Git on main, committed 84b82fb and created prd/0000-platform-architecture. Host docker ps succeeded without sudo; standalone Codex workspace-write with on-request approval successfully ran Docker after approval. Recheck for this session, do not infer all Docker commands are authorized. Other host containers exist; use project-specific Compose names and isolated resources.

The owner and ChatGPT reviewed architecture, security, contracts, design and manifest. docs/review-amendments.md captures the proposed corrections. No services or application code have been implemented, no original proposal/schema has been verified by a test, and Phase 1 has not been authorized. No access to ChatGPT chat history is needed. The repository documents are the source of truth.
