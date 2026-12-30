FROM python@sha256:326df678c20c78d465db501563f3492d17c42a4afe33a1f2bf5406a1d56b0e86 AS sdk-metadata
WORKDIR /sdk
COPY components/sdk-typescript/package.json typescript.json
COPY components/sdk-rust/Cargo.toml rust.toml
COPY components/sdk-python/pyproject.toml python.toml
COPY components/registry/sdk-releases.py .
RUN python sdk-releases.py > /sdk-releases.json

# Build from the repository root to embed the canonical wire schema.
FROM rust@sha256:c0a38f5662afdb298898da1d70b909af4bda4e0acff2dc52aea6360a9b9c6956 AS build
WORKDIR /src
RUN apt-get update && apt-get install -y --no-install-recommends musl-tools=1.2.5-3.1~deb13u1 && rm -rf /var/lib/apt/lists/*
COPY components/registry/Cargo.toml components/registry/Cargo.lock ./
COPY components/registry/migrations/ migrations/
COPY components/registry/src/ src/
COPY contracts/plugin-manifest.schema.json /manifest.schema.json
COPY contracts/sources/v1.schema.json /sources.schema.json
COPY contracts/services/interfaces.json /service-interfaces.json
COPY --from=sdk-metadata /sdk-releases.json /sdk-releases.json
ENV FP_MANIFEST_SCHEMA=/manifest.schema.json FP_SOURCES_SCHEMA=/sources.schema.json FP_SDK_RELEASES=/sdk-releases.json \
    FP_SERVICE_INTERFACES=/service-interfaces.json
RUN target="$(uname -m)-unknown-linux-musl" && rustup target add "$target" && \
    CC=musl-gcc cargo build --target "$target" --locked --release && \
    install -m 0555 "target/$target/release/fp-registry" /fp-registry

FROM scratch
COPY --from=build /fp-registry /usr/local/bin/fp-registry
USER 999:999
ENTRYPOINT ["/usr/local/bin/fp-registry"]
