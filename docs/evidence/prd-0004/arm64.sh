#!/usr/bin/env bash
set -euo pipefail
output=$(mktemp -d /tmp/fp-shell-arm64.XXXXXXXX)
trap 'rm -rf "$output"' EXIT
toolchain=fuzzypeanut-shell-toolchain:prd0004-arm64
docker build -t "$toolchain" -f docs/evidence/prd-0002/rust/qualification/Arm64Toolchain.Dockerfile docs/evidence/prd-0002/rust/qualification
docker run --rm --user "$(id -u):$(id -g)" -e CARGO_HOME=/tmp/cargo -e CARGO_TARGET_DIR=/out/target -e CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER=aarch64-unknown-linux-musl-gcc \
    -e CC_aarch64_unknown_linux_musl=aarch64-unknown-linux-musl-gcc \
    -v "$PWD/components/gateway:/src:ro" -v "$output:/out" "$toolchain" sh -ec '
    cargo build --manifest-path /src/Cargo.toml --target aarch64-unknown-linux-musl --locked --release
    install -m 0555 "/out/target/aarch64-unknown-linux-musl/release/fp-gateway" /out/fp-gateway
    readelf -h /out/fp-gateway | grep AArch64
    ! readelf -l /out/fp-gateway | grep INTERP
    ! readelf -d /out/fp-gateway | grep NEEDED
    echo "PASS no ELF interpreter or shared library dependency"
    set +e
    qemu-aarch64 /out/fp-gateway >/out/smoke.log 2>&1
    status=$?
    set -e
    test "$status" -eq 1
    cat /out/smoke.log
    grep -q "Gateway startup failed" /out/smoke.log
    echo "PASS QEMU execution reached configuration validation"'
mkdir "$output/dist"
cid=$(docker create --pull never --network none "${FP_SCAN_SHELL_IMAGE:-fuzzypeanut-shell:prd0004-current}")
trap 'docker rm "$cid" >/dev/null 2>&1 || true; rm -rf "$output"' EXIT
docker cp "$cid:/usr/share/fuzzypeanut/shell/." "$output/dist/"
cat > "$output/.dockerignore" <<'IGNORE'
target
smoke.log
IGNORE
cat > "$output/Dockerfile" <<'DOCKERFILE'
FROM scratch
COPY fp-gateway /usr/local/bin/fp-gateway
COPY dist/ /usr/share/fuzzypeanut/shell/
ENV FP_SHELL_DIST=/usr/share/fuzzypeanut/shell
USER 999:999
ENTRYPOINT ["/usr/local/bin/fp-gateway"]
DOCKERFILE
docker build --platform linux/arm64 -t fuzzypeanut-shell:prd0004-arm64 "$output"
docker image inspect fuzzypeanut-shell:prd0004-arm64 --format '{{.Id}} {{.Os}}/{{.Architecture}} {{.Size}} bytes, user {{.Config.User}}'
