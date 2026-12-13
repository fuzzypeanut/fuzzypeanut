# PRD 0014-3 — Documents increment 3: collaboration

Status: **Done.** Increment 3 of the [Documents PRD](0014-documents-native.md), which holds the shared context. The joint integration gate passed through Helm on Restricted K3s ([verification](../../docs/verification-documents.md#increments-2-and-3-integration-gate)). The collaboration performance follow-up is release qualification and is in [PRD 0061](../Todo/0061-foundation-release-qualification.md).

## Increment 3 collaboration acceptance

| Requirement | Acceptance evidence required |
|---|---|
| Ordered editing | Two authenticated browser contexts edit concurrently. Both converge on the same ordered document, and edits survive workload replacement. |
| Reconnect and recovery | Buffer unconfirmed operations through a network interruption, rebase on reconnect, and show explicit recovery when the retained operation history cannot cover a draft. |
| Review and access | Live remote cursor and range decorations follow current authorized editors. Withdraw a grant while a browser is open and confirm subsequent reads, writes and presence are denied. Verify concurrent undo and redo preserve another editor's changes. |
| Durable revisions | Verify ordered operations, canonical change attribution, previous revisions and restored data with the real database. |

The [Increment 3 verification record](../../docs/verification-documents.md#increment-3-real-time-collaboration) tracks the signed Compose evidence and remaining qualification.

## Increments 2 and 3 integration gate

Qualify the actual signed package on Restricted K3s through Helm against the integrated scoped group contract. Exercise the library, direct links, individual and group role enforcement, discussion and revision durability, concurrent browser edits and peer selections, rebase, undo/redo, revocation and conflict recovery. Verify a browser-closed draft can be recovered by its original authorized account and organization, incl. negative checks from a second account and organization. Record sustained collaborative editing throughput, convergence, latency and resource observations. Owner integration remains a separate approval.

The signed Helm qualification and remaining release obligations are recorded in the [joint integration gate evidence](../../docs/verification-documents.md#increments-2-and-3-integration-gate).

### Collaboration performance follow-up

Keep the controlled K3s benchmark as a regression baseline. It measured 1.30 s p95 and 2.32 s p99 edit-to-peer visibility with three authenticated browsers and a populated document. Identify time spent in polling, Gateway and Authorization checks, rebase and commit before tuning. Record p50, p95, p99, correctness, CPU, memory and storage growth under longer mixed editing and reconnect runs with more editors and larger and image-heavy documents. Preserve current withdrawal, authorization and retry checks during tuning. These measurements and latency improvements remain release qualification and do not gate the approved private deployment.
