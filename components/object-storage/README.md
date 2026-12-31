# Object storage

VersityGW 1.12.0, the S3-compatible storage of Files, built from the unchanged upstream source. The upstream image is not used because its Alpine base has open advisories and packages under GPL-2.0 ([review](../../docs/licenses/versitygw.md)).

| Pinned | Where |
|---|---|
| Source: `github.com/versity/versitygw` v1.12.0, commit `830eaa9e09dc69ac2c9305d27bc1682d264f83c9` | Version in `go.mod`, checksum in `go.sum` |
| Every Go module it is built with | `go.mod` and `go.sum` |
| Go toolchain | Image digest in `Dockerfile` |

The image is `scratch` with two static programs, and runs as 999:999. `object-storage` (`start.go`) reads the root credentials from `/tls/access` and `/tls/secret`, because VersityGW takes them only from its environment or command line. It creates the bucket directory that `FP_BUCKET` names, if any, and then becomes `versitygw` with the arguments of the container. The default arguments serve `/data` on port 7070 with the certificate in `/tls`.

## Test

`tests/run.sh IMAGE` writes a volume with the upstream image, reads it with ours, and goes back. Every object must keep its bytes and metadata both ways.

## Changing a version

The module versions in `go.mod` are upstream's own for 1.12.0, except `golang.org/x/net` and `golang.org/x/crypto`, which are newer because of a [security finding](../../docs/licenses/versitygw.md#two-newer-modules). Run `go mod tidy` in the toolchain image after a change, and update the version, commit and time in `Dockerfile` with VersityGW itself. A changed license file stops the image build until it is reviewed in [`go.toml`](../../tools/distribution/notices/go.toml).
