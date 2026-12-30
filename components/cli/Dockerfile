FROM python@sha256:326df678c20c78d465db501563f3492d17c42a4afe33a1f2bf5406a1d56b0e86 AS sdk-metadata
WORKDIR /sdk
COPY components/sdk-typescript/package.json typescript.json
COPY components/sdk-rust/Cargo.toml rust.toml
COPY components/sdk-python/pyproject.toml python.toml
COPY components/registry/sdk-releases.py .
RUN python sdk-releases.py > /sdk-releases.json

# Build from the repository root: the validation rules are the Registry's own source files.
FROM rust@sha256:c0a38f5662afdb298898da1d70b909af4bda4e0acff2dc52aea6360a9b9c6956 AS build
WORKDIR /src/components/cli
COPY components/cli/Cargo.toml components/cli/Cargo.lock ./
COPY components/cli/src/ src/
COPY components/registry/src/manifest.rs components/registry/src/strict_json.rs components/registry/src/validation.rs \
    components/registry/src/version.rs /src/components/registry/src/
COPY contracts/plugin-manifest.schema.json /src/contracts/
COPY contracts/services/interfaces.json /src/contracts/services/
COPY contracts/fixtures/application.json /src/contracts/fixtures/
COPY --from=sdk-metadata /sdk-releases.json /sdk-releases.json
ENV FP_MANIFEST_SCHEMA=/src/contracts/plugin-manifest.schema.json FP_SDK_RELEASES=/sdk-releases.json \
    FP_SERVICE_INTERFACES=/src/contracts/services/interfaces.json
RUN target="$(uname -m)-unknown-linux-musl" && rustup target add "$target" && \
    cargo build --target "$target" --locked --release && \
    install -m 0555 "target/$target/release/fp" /fp

FROM build AS test
RUN cargo test --locked

FROM scratch
COPY --from=build /fp /usr/local/bin/fp
USER 65534:65534
ENTRYPOINT ["/usr/local/bin/fp"]
