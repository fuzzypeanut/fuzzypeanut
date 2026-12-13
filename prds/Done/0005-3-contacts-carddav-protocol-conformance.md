# PRD 0005-3 — Contacts CardDAV protocol conformance

Status: **Done.** Increment 3 of [PRD 0005](0005-conformance-plugin.md), which holds the shared context. Its CI closure criterion passed on main. Under the 2026-12-13 definition of done, owner acceptance, client interoperability and signed dev.23 in owner-dev are on the [owner checklist](../../docs/owner-checklist.md), and accessibility, security and the cross-adapter uninstall limitation are in [PRD 0061](../Todo/0061-foundation-release-qualification.md).

## Protocol conformance increment

Contacts `1.0.0-dev.23` with migration `0014` implements the mandatory protocol row above. It builds on PRD 0017 sharing. [Protocol matrix and evidence](../../docs/verification-prd-0005.md#carddav-protocol-conformance-dev23)

Owner decisions applied:

- A PUT or DELETE on an existing card is allowed without `If-Match`. A supplied `If-Match` that does not match still gets 412, and `If-None-Match: *` on an existing card gets 412. The native API keeps requiring revisions.
- Cards are stored and returned in vCard 3.0 or 4.0, as submitted, and both versions are advertised. A request for the other version gets 403 `CARDDAV:supported-address-data-conversion`.
- WebDAV Class 3 without Class 2. LOCK, UNLOCK and MKCOL get 405. Lock-token conditions in `If` evaluate false.

Closure criteria. PRD 0005 closes on development evidence once the owner accepts these results:

- the CI `service contacts-starter` run of the conformance cases;
- the Contacts and Gateway unit suites;
- the existing qualification above.

These gates stay open and are not claimed:

| Open gate | Depends on |
|---|---|
| Complete-suite Compose and Kubernetes runs of Contacts and connected-device scope | **Passed.** Contacts part on main `7ee047e`: runs [48699046453](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48699046453) and [48699049764](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48699049764). Connected-device and CardDAV part on `87c3407` (pull request #78, installer `carddav` phase): Compose, upgrade, Helm on Restricted K3s and 4 GiB, AMD64 and ARM64, runs [48817954875](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48817954875) and [48817954707](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48817954707). |
| Thunderbird, Apple Contacts and DAVx5 interoperability | A human-run client session per client |
| End-to-end Gateway forwarding of the new methods and headers | **Passed** in the `carddav` runs above on Compose and Helm/K3s, AMD64 and ARM64: PROPFIND, REPORT, PROPPATCH, COPY and MOVE with `Destination`, `Overwrite` and `If`, LOCK, conditional PUT and DELETE. |
| Signed dev.23 in owner-dev | Owner deployment |
| ARM64 runtime, release accessibility and security qualification | The Contacts dev.23 workload and CardDAV ran on ARM64 under Compose, Helm and 4 GiB in the runs above. Accessibility and security remain existing release gates. |

The CI conformance closure criterion passed on main as well: `service (contacts-starter)` in [48699052928](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48699052928), with all 13 CardDAV cases. [Run evidence](../../docs/verification-prd-0005.md#release-gate-runs-on-main-7ee047e)

Two jobs in that Native qualification run failed. Neither exercises Contacts, and neither gates this PRD:

- `signed-compose` (Mail and Files signed interop): the Files page showed "The authorized application catalog is unavailable", and waiting for the "My files" heading timed out.
- `restricted-k3s-probe`: `kubectl get nodes` succeeded before the node registered, so `kubectl wait` found no matching resources.

Both also failed in the earlier main dispatch [48494762715](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48494762715), but `signed-compose` failed there at enrollment ("Enter the setup key manually"), not on the catalog. Pull request #76 fixed both: the probe now waits for a registered node, Ready and the default service account, and the signed Mail/Files fixture now configures the Gateway with the approved platform manifest instead of the signed index reference (a test defect). Both passed in dispatch [48811320573](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48811320573). [Details](../../docs/verification-prd-0005.md#signed-compose-and-restricted-k3s-probe-fixes)

**Cross-adapter uninstall (deferred).** Registry keeps a Kubernetes uninstall pending when the organization's earlier execution has a Compose cleanup observation. This limitation is recorded, not fixed, in PRD 0005. [PRD 0061](../Todo/0061-foundation-release-qualification.md) is the suggested destination; no scope was added to it.
