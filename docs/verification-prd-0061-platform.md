# Verification: platform gates of PRD 0061

Local AMD64 runs on 2026-12-27 on disposable K3s nodes in Docker, with both namespaces under Restricted Pod Security. They cover the multi-replica and replacement gates of [PRD 0061](../prds/Todo/0061-foundation-release-qualification.md). The OIDC browser cases are in [verification-prd-0019](verification-prd-0019.md#restricted-k3s-browser-runs-2026-12-27) and VersityGW is in its [review](licenses/versitygw.md). ARM64 was not run.

## Recovery and revocation with three replicas

`tools/installer/tests/replicas.sh` installs the suite, runs three replicas each of Identity, Authorization, Audit, Registry, both fp_auth instances and both Gateways, and asks every replica at its own Pod address. Times start at the authority's own journal entry. The limit is five seconds ([PRD 0002](../prds/Done/0002-identity-authorization-audit.md)). Values are the slowest replica's last accepted answer.

| Withdrawal | Checked on every replica | Slowest |
|---|---|---|
| Policy denies one member Contacts | Gateway route; Authorization with fresh proofs | none after it |
| Administrator disables Contacts | Gateway route | 20 ms |
| `recover-administrator` (PRD 0006 AR-4) | Sessions at both Gateways, Contacts route, WebDAV credential, new delegations | 143 ms |
| | Last delegated proof issued before it | 3.4 s (proofs live four seconds) |
| | Open WebDAV upload; nothing of it was stored | 0.8 s |
| | Open WebDAV download | 2.7 s |

An earlier run, before the review changes, measured up to 4.2 s for the download, 1.0 s for the upload and 3.6 s for the proof. The download time includes data that was already in socket buffers, which the test read at about 1.6 MB/s, so it is an upper bound. No replica accepted anything again after its first refusal, and access that was not withdrawn kept working.

Then one replica of each service was killed in turn under continuous reads and writes, and after that PostgreSQL:

- Of about 3,950 reads during the eight replica losses, two failed.
- After the loss of PostgreSQL the last failed read was 1.4 s later. In the earlier run it was 24.9 s.
- No failure was reported as a denial. All 782 acknowledged writes exist exactly once.

Limits of this evidence: the chart still runs one replica of each service, and `suite.sh start` and `update` set that number again. Three replicas used 87 of PostgreSQL's 100 connections under this load, and the Registry has since got a larger pool, so `max_connections` is now 200. PostgreSQL itself had one instance.

#### Repeated on 2026-12-29

The whole script passed on a clean checkout of `ab1765a5514a` ([output](evidence/prd-0061-platform/replicas-2026-12-29.txt)):

| Measurement | Result |
|---|---|
| Open WebDAV transfers after the policy denied the member Files | Last accepted answer after 984 ms; Identity recorded all six |
| Open WebDAV transfers after `recover-administrator` | Last accepted answer after 872 ms; Identity recorded all six |
| Last delegated proof issued before the recovery | 3.7 s (proofs live four seconds) |
| Loss of one replica of each service | 4 of 3,213 reads failed; the last one 14.7 s after the loss of one admin replica |
| Loss of PostgreSQL | 9 of 526 reads failed, the last after 4.5 s |
| Kill and restart of the node | Every Pod ran again after 43 s; 191 of 1,117 reads failed, the last after 39.6 s |
| PostgreSQL under this load | 92 of 200 connections; at most 1,389 of 1,536 MiB memory |

No acknowledged write was lost or repeated, and no failure was reported as a denial.

Two earlier runs did not pass:

- On `f153df865b34` a WebDAV upload was refused, because Identity did not answer the Gateway's check within two seconds. In the next run PostgreSQL logged a commit of 2.4 s during the same upload, which that time succeeded. Checks that record nothing no longer wait for the disk.
- On `505502a1bf8b` the recovery step failed. A disk load test ran on the same machine at the time, and the open transfers had ended with 503 before the recovery.

**Remaining limit:** the record of a new use of a device credential still waits for the disk, because it is a security event. A disk that needs more than two seconds for a commit can still refuse a request at that point. The log of slow statements from the passed run was not kept, so it is not known whether one occurred there.

### Defects found and fixed

1. **A revoked device could finish an open WebDAV transfer.** The Gateway checked the credential only when a transfer began. With the earlier Gateway, downloads on all three replicas continued for the whole eight seconds the test watched ([output](evidence/prd-0061-platform/unfixed-gateway-download.txt)). The Gateway now checks the credential, policy and route every second in both directions. Identity records the request as one use, and records a refusal that ends a transfer. Open WebDAV requests have their own 64 slots, at most 16 for each credential, so slow devices do not take the slots of the Shells. A check without an answer is repeated until 4.5 seconds after the last confirmed one.
2. **A slow client lost its download.** When a check became due while a chunk waited for the client, the Gateway ended the transfer as if access had been withdrawn. This also affected browser downloads. It now repeats the check and continues, and ends a transfer whose client takes nothing for 30 seconds.

3. **A re-enablement could be refused as stale.** The Registry read the organization's generation and its packages from two database snapshots. A disablement committed between them listed the disabled plugin with the earlier generation, and the Registry then refused the re-enablement the Shell offered. It now reads both from one snapshot. `components/registry/tests/source_install.py` holds the read open at that point: it returned generation 6 with the packages of generation 7 before the fix, and passes with it. The hosted `helm-replicas` job failed at this step on `19dc886`; its log does not show the refusal's code, so this defect is the likely cause, not a proven one.

The first two have regression tests in `components/gateway/src/main.rs` (52 tests passed in hosted CI at `416319b`) and in `replicas.sh`. `components/gateway/tests/forwarding.py` also passed with two replicas of the fixed Gateway, run from a copy of `run-tls.sh` that names current images. CI does not run that suite.

The hosted job failed a second time on `c450616`, in the test script and not the product: `head -1` closed the pipe of a `kubectl` command and the script stopped with exit 141 before the replica losses. It now asks for one name. A third time, on `f4f0399`, every replica-loss measurement passed, but the last browser check used a `kubectl port-forward` that most likely ended with the stopped Gateway Pod. The script now opens it again first, and the job passed in full on `07ac909`.

## Replacement of all seven applications

`tools/installer/tests/replacement.sh` installed `751f7107d0fb`, seeded records in all seven applications, and updated to a target based on `finish/0052-app-pins` (`d6eac72fe06c`, pull request #256). That branch changes Files, Documents, Spreadsheets and Presentations. A disposable commit on top raised the versions of Contacts, Calendar and Mail and carried the new VersityGW pin.

| Check | Result |
|---|---|
| All seven run another signed version and package in new Pods | Passed; four also run another server image, the three version bumps do not |
| Records of all seven, including file content by SHA-256 | Intact after the update, after re-enablement and after rollback |
| Every application opens; server appearance still governs the Shells | Passed |
| Administrator disables and re-enables each replacement | Passed for all seven |
| Rollback restores the seven earlier releases | Passed |
| Duration | Update 855 s, rollback 210 s |

This script is not in CI: it needs a second checkout that gives all seven applications another version. This branch now includes the 0052 pins (`d6eac72fe06c`), so the next release of the seven applications can serve as that target. The theme check covers the Shell and its policy, not a pixel comparison of each application.

## Presentations dependency advisories

Reviewed for `1.0.0-dev.14` (`655b810`) with Trivy, which matches a downloaded database locally: no npm finding. One Rust finding, CVE-2023-49092 in `rsa` 0.9.10, is only in `Cargo.lock`: `cargo tree --locked -i rsa --target all --all-features` shows that no build includes it. Repeat this for each release. [PRD 0016](https://github.com/fuzzypeanut/presentations/blob/main/prds/Done/0016-presentations-native.md#outstanding-qualification) in the Presentations repository still lists the review as open.

## Commands

```
FP_HOME=DIR FP_TEST_BROWSER_IMAGE=IMAGE FP_TEST_WHEELS=DIR bash tools/installer/tests/replicas.sh
FP_HOME=DIR FP_TEST_BROWSER_IMAGE=IMAGE FP_TEST_TARGET=CHECKOUT bash tools/installer/tests/replacement.sh
```

The replica run and the browser runs that followed the review used images built from `071be4f4e013`. Output: [replicas](evidence/prd-0061-platform/replicas.txt), [replacement](evidence/prd-0061-platform/replacement.txt), releases [before](evidence/prd-0061-platform/releases-before.txt) and [after](evidence/prd-0061-platform/releases-after.txt).
