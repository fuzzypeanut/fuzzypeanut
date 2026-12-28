# VersityGW licence and security review

Reviewed on 2026-12-27 for [PRD 0061](../../prds/Todo/0061-foundation-release-qualification.md). VersityGW is the object storage bundled for Files. The suite runs the upstream image unchanged, by digest. No exception has been granted.

## Upgrade

The suite moved from 1.11.0 to 1.12.0, `versity/versitygw@sha256:6c597c8e9f7aa4ea25ebc1c414349949d1b385a08eac84705e1ec2a876bb8158` (upstream commit `830eaa9e09dc69ac2c9305d27bc1682d264f83c9`). Version 1.12.0 fixes three upstream advisories of medium severity that affect 1.11.0: GHSA-95v6-hw2v-cpjg, GHSA-xqp8-2x65-xm3c and GHSA-4g3w-3gjv-phv9.

| Trivy result, AMD64 | 1.11.0 | 1.12.0 |
|---|---|---|
| Critical | 0 | 0 |
| High | 19 | 9 |
| Medium | 20 | 8 |

Stored data was checked on one POSIX volume on 2026-12-27. Version 1.12.0 completed a multipart upload that 1.11.0 had begun and returned both objects and their metadata unchanged. After a return to 1.11.0, the objects tested, including one written by 1.12.0, read back identically.

## What is still open

**Security.** Upstream has published no image with fixes for the nine high findings, which are six advisories:

| Advisories | Where | Fixed in |
|---|---|---|
| CVE-2026-97044, 97048, 97049, 97050, 97053 | The gateway binary: Go 1.27.4 and `golang.org/x/net` 0.63.0 | Go 1.27.5, `x/net` 0.64.0 |
| CVE-2026-124747 | Alpine's busybox, in the FTP resume of `wget` | busybox 1.38.0-r12 |

How they apply to the suite, from the 1.12.0 source and our configuration:

| Advisory | Effect | Does our use reach it? |
|---|---|---|
| CVE-2026-97048 | Memory use from crafted `Content-Type` or `Content-Disposition` headers | Possibly: the server parses these headers on form uploads. Only a caller on the storage network, which is Files, can send one. |
| CVE-2026-97050 | CPU or memory use from crafted JSON | Possibly: the server parses JSON policies. Same limit on who can send one. |
| CVE-2026-97049 | Memory use in Go's multipart form reader | Unlikely: the server has its own multipart reader. |
| CVE-2026-97044 | CPU use from a long international host name | No known path: it concerns names the program connects to, and the suite gives it none. |
| CVE-2026-97053 | An HTTPS proxy can read later requests | No: the suite configures no proxy. |
| CVE-2026-124747 | Code execution through `wget` from an FTP server | No: nothing in the container runs `wget`. |

So two of the six could matter, and their effect would be a storage outage, not disclosure or code execution. The storage container is limited to 256 MiB on Compose.

The suite's configuration limits them: only approved Files workloads reach the storage service, it runs as user 999 with no capabilities and a read-only root, and nothing in it calls `wget`. `govulncheck` finds call paths from the program to six Go advisories, mostly in its administration and separate IAM commands, which the suite does not run. This is a reason to judge the risk, not proof that they cannot be reached.

**Licence.** VersityGW itself is Apache-2.0. Its Alpine base image also carries nine packages under GPL-2.0 (among them busybox, apk-tools and musl-utils), which the [policy](README.md) does not allow without an approved exception. A release mirror redistributes them.

## Decision for the owner

- **Option A, recommended: build our own image.** Build the unchanged 1.12.0 source with Go 1.27.5 and `x/net` 0.64.0 into an image without Alpine. `govulncheck` reports no vulnerabilities for that build, and there are no GPL packages. It needs approval to publish one more image, and the storage start command, which uses a shell today, must change. The build was tried; the image was not made or tested.
- **Option B: a time-limited exception** for the upstream digest above. It must name the six advisories and the nine GPL-2.0 packages, and end when upstream publishes a fixed image or on a date the owner sets. The licence part has no upstream fix, because the packages come with Alpine.
- **Until the owner decides,** this gate stays open and no exception applies.
