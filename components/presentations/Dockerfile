FROM rust@sha256:c0a38f5662afdb298898da1d70b909af4bda4e0acff2dc52aea6360a9b9c6956 AS build
RUN apt-get update && apt-get install -y --no-install-recommends musl-tools=1.2.5-3.1~deb13u1 && rm -rf /var/lib/apt/lists/*
WORKDIR /src/components/presentations
COPY components/sdk-rust ../sdk-rust
COPY components/presentations/Cargo.toml components/presentations/Cargo.lock ./
COPY components/presentations/backend backend
COPY components/presentations/migrations migrations
RUN target="$(uname -m)-unknown-linux-musl" && rustup target add "$target" && \
    CC=musl-gcc cargo build --target "$target" --locked --release && \
    install -m 0555 "target/$target/release/fp-presentations" /fp-presentations

FROM scratch
COPY --from=build /fp-presentations /usr/local/bin/fp-presentations
USER 999:999
ENTRYPOINT ["/usr/local/bin/fp-presentations"]
