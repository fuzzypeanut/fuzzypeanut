# VersityGW, the S3-compatible object storage of Files, built from the unchanged upstream source (README.md).
# go.mod names its version and go.sum the checksum of its source and of every module it is built with.
FROM golang@sha256:9e90ede802d84ae4c908cea5ebd9751386bd5c925d94e51c45b38844341e4e50 AS build
WORKDIR /src
ENV CGO_ENABLED=0 GOTOOLCHAIN=local GOFLAGS=-mod=readonly
COPY go.mod go.sum ./
RUN go mod download && go mod verify
COPY start.go start_test.go ./
# Upstream's own build sets these three values. The time is that of the commit, so that every build gives the same bytes.
# The build tools set CARGO_BUILD_JOBS in every build stage; it limits Go here.
RUN export GOMAXPROCS="${CARGO_BUILD_JOBS:-4}" && \
    go test . && \
    go build -trimpath -buildvcs=false -o /object-storage . && \
    go build -trimpath -buildvcs=false -o /versitygw \
        -ldflags "-X=main.Version=v1.12.0 -X=main.Build=830eaa9e09dc69ac2c9305d27bc1682d264f83c9 -X=main.BuildTime=2026-12-07T16:42:51Z" \
        github.com/versity/versitygw/cmd/versitygw

FROM scratch
COPY --from=build /object-storage /usr/local/bin/object-storage
COPY --from=build /versitygw /usr/local/bin/versitygw
USER 999:999
EXPOSE 7070
ENTRYPOINT ["/usr/local/bin/object-storage"]
CMD ["--port", ":7070", "--cert", "/tls/tls.crt", "--key", "/tls/tls.key", "--quiet", "posix", "/data"]
