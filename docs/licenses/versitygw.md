# VersityGW licence and security review

VersityGW is the object storage bundled for Files. Reviewed for [PRD 0061](../../prds/Todo/0061-foundation-release-qualification.md) on 2026-12-27, and again on 2026-12-30 for our own image. No exception for a security finding has been granted.

The suite runs version 1.12.0 (upstream commit `830eaa9e09dc69ac2c9305d27bc1682d264f83c9`) in an image that we build from the unchanged source, [components/object-storage](../../components/object-storage/README.md). The owner approved this on 2026-12-30. The upstream image, `versity/versitygw@sha256:6c597c8e9f7aa4ea25ebc1c414349949d1b385a08eac84705e1ec2a876bb8158`, now serves only the development storage of `owner-dev`.

| AMD64 | Upstream image | Our image |
|---|---|---|
| Critical findings (Trivy) | 0 | 0 |
| High | 9, from 6 advisories | 0 |
| Packages under GPL-2.0 | 9, from Alpine | None |
| Contents | Alpine, the gateway built with Go 1.27.4 | Two static programs built with Go 1.27.5, and the licence texts |

The figures for our image are confirmed for the image that CI built for pull request 320: on 2026-12-31 the scan with that day's list of vulnerabilities found nothing high or critical ([job](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/52890369329/job/163744366209)). Every release scans it again.

## Two newer modules

VersityGW 1.12.0 names `golang.org/x/net` 0.63.0, which has CVE-2026-97044, and upstream has no newer release. We build with 0.64.0, which has the fix, and with `golang.org/x/crypto` 0.60.0 instead of 0.59.0, because `x/net` 0.64.0 needs it. Upstream made the same change, and no other, on 2026-12-11 in commit `3adff5c588869b32c95fc0e64fb322e5c3e5b5b9`. VersityGW's own source stays unchanged, and every other module has the version that 1.12.0 names. The owner approved the two newer versions on 2026-12-31.

When a VersityGW release includes both versions, update to it and remove this section.

## Licences

The program contains 81 Go modules, its own included, and the Go standard library, all under licences that the [policy](README.md) allows. Five modules of HashiCorp are under MPL-2.0 and are [recorded there](README.md#weak-copyleft-file-level-compatible-with-obligations). Go modules declare no licence, so each licence file was reviewed and is recognized by its checksum in [`go.toml`](../../tools/distribution/notices/go.toml). The program also embeds a web interface, which the suite does not switch on, with Tailwind CSS and CryptoJS (MIT) and the Roboto font (Apache-2.0).

## The six advisories of the upstream image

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

The suite's configuration limits all of them: only approved Files workloads reach the storage service, and it runs as user 999 with no capabilities and a read-only root.

## Upgrade from 1.11.0

Version 1.12.0 fixes three upstream advisories of medium severity that affect 1.11.0: GHSA-95v6-hw2v-cpjg, GHSA-xqp8-2x65-xm3c and GHSA-4g3w-3gjv-phv9. Stored data was checked on one POSIX volume on 2026-12-27. Version 1.12.0 completed a multipart upload that 1.11.0 had begun and returned both objects and their metadata unchanged. After a return to 1.11.0, the objects tested, including one written by 1.12.0, read back identically.
