# Vulnerability register of the infrastructure images

Third-party images that an installation runs, scanned on 2026-12-28, and again on 2026-12-30, for [PRD 0061](../prds/Todo/0061-foundation-release-qualification.md) (AMD64, high and critical). **Every finding here is open.** None is mitigated, marked not applicable or suppressed. On 2026-12-30 the owner accepted those of the PostgreSQL, Python and ORAS images for a limited time, and on 2026-12-31 also CVE-2026-159452, which was added after that decision ([decision](#decision-of-the-owner)). Only the owner can accept one.

[infrastructure-findings.tsv](infrastructure-findings.tsv) lists each finding by image digest, severity, advisory and package. The `Infrastructure findings` workflow scans the pinned images again weekly and when a pin changes. It fails on a finding that the list lacks and on a listed image that is no longer pinned. To add or remove rows, run `tools/distribution/scan-infrastructure.sh --write` and describe every new advisory below in the same pull request.

## Images of the supported installation

| Image | Used for | Critical / high before | Now | Open advisories |
| --- | --- | ---: | ---: | ---: |
| PostgreSQL 18.7 (Debian 13), `6ffe8a1f…` | The database, and helper containers of `suite.sh` | 2 / 128 | 2 / 115 | 58 |
| Python 3.13.18 slim (Debian 13), `8ecf205d…` | Short-lived installer scripts; on Kubernetes also the readiness check | 0 / 69 | 0 / 59 | 22 |
| ORAS 1.5.0, `c5ae490b…` | Fetching a published release | 0 / 18 | 0 / 3 | 1 |

Counts are packages with a finding, so one advisory can count several times. First-party images are scanned separately, by `container-candidates.yml` and `release.yml`.

VersityGW, the object storage, is no longer an upstream image: the suite builds its own ([review](licenses/versitygw.md)).

## Upgrades made

- **PostgreSQL** stays on 18.7; the newer image has rebuilt Debian packages. It fixes CVE-2026-107494 and CVE-2026-124709 (OpenSSL), CVE-2026-124851 (zstd), CVE-2026-136270 (glibc) and CVE-2026-150246 (shadow). It is the newest upstream image of 18 on Debian 13.
- **Python** stays on 3.13.18 and gains the same five fixes. It is the newest upstream image of 3.13.
- **ORAS** moved from 1.4.0 to 1.5.0. This fixes nine advisories, five of them in the Go standard library that `oras` uses to reach the registry.

PostgreSQL was tested on one data volume with the suite's `postgresql.conf`, `pg_hba.conf` and container restrictions. The old image wrote 20,000 rows with English, ICU and trigram indexes. The new image opened the volume, returned the same rows and passed `amcheck` on the B-tree indexes, with unchanged collation versions. The old image then opened it again, and the new image recovered it after a kill.

## PostgreSQL: what is open

No newer image of PostgreSQL 18 on Debian fixes any of these. Debian lists every package below as vulnerable in Debian 13, without a security update. It rates them minor, except for krb5, which it has not rated, and acl, which it plans to fix in a point release.

| Finding | Does our use reach it? | What remains |
| --- | --- | --- |
| **libxml2, critical:** [CVE-2026-6653](https://security-tracker.debian.org/tracker/CVE-2026-6653), use after free while reading a document type definition | **Yes, through SQL.** `xmlparse` accepted a document type definition from an unprivileged database role. No SQL in the platform, fp-auth or the seven applications uses XML functions. | Anyone who can run SQL, such as a compromised service or an approved plugin with its own database, may crash the shared database server. The advisory describes denial of service. |
| libxml2: CVE-2026-86138, CVE-2026-86143 (integer overflows) | Possibly, by the same route. No safe input limit was established. | As above, with possible memory corruption. |
| libxml2: CVE-2026-86140 (validation), CVE-2026-86142 (XPointer), CVE-2026-86144 (XInclude) | No path found. PostgreSQL does not request validation, and its binary imports no XPointer or XInclude function. | Low. |
| libxml2: CVE-2026-74860 (Python bindings) | No. The image has no Python. | None known. |
| **gosu, critical and high:** CVE-2025-68121 and 29 more in Go 1.24.6 (rows with package `stdlib`) | No. The entrypoint calls `gosu` only as root, the database runs as user 999, and the helper containers bypass the entrypoint. `govulncheck` finds no vulnerable function called in this binary. | None known. gosu 1.20 is the newest release, and its authors [do not rebuild](https://github.com/tianon/gosu/blob/master/SECURITY.md) for Go advisories that it does not reach. |
| krb5: CVE-2026-137717, CVE-2026-144713, CVE-2026-144715 | No path found. Two concern the Kerberos server programs, which the image lacks. The third needs Kerberos sign-in, and `pg_hba.conf` allows only passwords. | Low. The library is linked into the server. |
| glibc: CVE-2026-146838 | No. It needs the `yi_US` locale, which the image lacks. | None known. |
| SQLite: CVE-2026-119373, 119374, 119379, 119586, 154739, 154740 | No path found. PostgreSQL does not link SQLite; `gpg` and login tools do. The SQLite shell is absent. | Low. |
| SQLite: CVE-2026-159452 (added on 2026-12-30), heap overflow in the full-text search FTS5 before 3.55.0 | No path found. It needs a crafted database or index. In this image only `gpg`, `keyboxd`, `lslogins` and `liblastlog2` link SQLite, and our scripts call none of them. The server, its 81 extension libraries and its running processes do not load it. | Low. |
| util-linux: CVE-2026-76642, 78408, 78409, 78410 | No path found. They need `mount` with privileges or `nsenter` as root. The database runs without capabilities or new privileges. | Low. |
| systemd: CVE-2026-16742 | No. It is in `systemd-homed`, which the image lacks. | None known. |
| GnuPG: CVE-2026-24882 | No. It is in `tpm2daemon`, which the image lacks. | None known. |
| acl CVE-2026-54369, dpkg CVE-2026-91094, ncurses CVE-2025-69720, Perl CVE-2026-9538 | No path found. Nothing in the suite runs the affected function, `dpkg-source`, `infocmp` or `Archive::Tar` in this image. | Low. |

## Python: what is open

The Debian findings are the PostgreSQL ones for SQLite, util-linux, glibc, systemd, acl, dpkg, ncurses and Perl, with the same vendor status. The installer's scripts do not use `sqlite3` or run those programs, and the image has no `yi_US` locale. For CVE-2026-159452, checked on 2026-12-30: only Python's `sqlite3` module, `lslogins` and `liblastlog2` link SQLite in this image. No script in `tools/installer` imports that module or runs `lslogins`, and importing the standard modules that they use did not load SQLite.

Five more are in libraries inside `pip`: setuptools CVE-2025-47273, msgpack CVE-2026-114613 and GHSA-6v7p-g79w-8964, urllib3 CVE-2026-97687 and CVE-2026-97689. The installer never runs `pip`. Fixed library versions exist, but no 3.13 image contains them yet.

## ORAS: what is open

CVE-2026-124747 is in Alpine's busybox, in the FTP resume of `wget`. The container runs only `/bin/oras`, as the operator's own user. Alpine has a fix (1.38.0-r12); no ORAS release contains it yet.

## Decision of the owner

**Accepted on 2026-12-30 until fixed images exist, at most until 2027-03-31:** the findings of the PostgreSQL, Python and ORAS images above, with the digests and advisories that this page and the [list](infrastructure-findings.tsv) had from the scan of 2026-12-28.

**Accepted on 2026-12-31 on the same terms: CVE-2026-159452** (SQLite, in the PostgreSQL and Python images). It was added on 2026-12-30, after the owner had been asked about the others. No way was found by which our applications use the faulty part. SQLite 3.55.0 fixes it, but on 2026-12-31 Debian 13, on which both images are built, had no fixed package and rated it minor.

- **Until they are fixed, approve only trusted plugins,** because a plugin can run SQL on the shared server. The libxml2 findings are the only ones that our use is known or likely to reach.
- **A new high or critical finding is not covered.** It goes back to the owner, also shortly before a release.
- **No check enforces the end date yet.** It is a dated task on the [owner checklist](owner-checklist.md#owner-acceptances-and-approvals). An automatic check can follow after 1.0.
- **VersityGW is not part of this.** Its upstream image is replaced by one of our own ([review](licenses/versitygw.md)).

The other options were:

- **Alternative for PostgreSQL: the Alpine image** of 18.7. On 2026-12-28 it had only the gosu findings and the busybox one. It uses another C library, so text sorts differently, and existing databases would need a dump and restore and a full qualification. It is not worth that for a denial of service that Debian plans to fix.
- **Waiting until there are no findings** was not possible. Neither Debian nor gosu has a fix to take.

Debian plans to fix five of the libxml2 findings and the Python-binding one in a point release. CVE-2026-6653 has no announced date.

## Images that the supported installation does not run

The older [foundation deployment](../components/deploy/README.md) (`components/deploy/compose.yaml` and the `fuzzypeanut` chart) also pins the images below. `suite.sh` never starts them, so the workflow does not scan them. They were not changed. Before anyone deploys them, take the proposed image and qualify it.

| Image | Critical / high | Advisories | Proposal |
| --- | ---: | ---: | --- |
| Valkey 9.2.1, `89a978da…` | 0 / 9 | 3, all busybox | 9.2.2, `63acba13…`: none left |
| OpenTelemetry Collector 0.156.0, `0beba82d…` | 0 / 33 | 29 | 0.167.0, `5aa3a450…`: none left. Its configuration needs a check across 11 releases. |
| RabbitMQ 4.4.1, `081a2fa0…` | 0 / 10 | 7: glibc, shadow and five Go advisories in `pebble` | None yet. 4.4.2 has the same ten; Ubuntu has fixed packages for the first two. |
| Redis 8.6.8, `876fabd2…` | 0 / 61 | 21 | Test overlay for operators who replace Valkey. Not reviewed further. |

GreenMail, Keycloak, Dex, K3s, rclone, Playwright and the `registry` image serve tests or the release workflow only. The Rust, Node and Helm images are build or test tools. None was scanned here.

## History

The [PRD 0001 register](vulnerability-disposition-prd-0001.md) and its [evidence](evidence/prd-0001) describe digests from early December 2026, scanned with Grype. Their counts are not comparable with these.
