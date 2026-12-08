FROM rust@sha256:c0a38f5662afdb298898da1d70b909af4bda4e0acff2dc52aea6360a9b9c6956 AS rust
FROM ghcr.io/cross-rs/aarch64-unknown-linux-musl@sha256:f5078e4b9f09da5db33152452498b44a25623a2fa756a91ada0a739466226e69
COPY --from=rust /usr/local/rustup /usr/local/rustup
COPY --from=rust /usr/local/cargo /usr/local/cargo
ENV RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/usr/local/cargo PATH=/usr/local/cargo/bin:$PATH
RUN rustup target add aarch64-unknown-linux-musl && rustc --version && command -v aarch64-unknown-linux-musl-gcc && command -v qemu-aarch64
