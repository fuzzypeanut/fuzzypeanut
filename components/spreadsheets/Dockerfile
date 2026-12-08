FROM rust@sha256:c0a38f5662afdb298898da1d70b909af4bda4e0acff2dc52aea6360a9b9c6956 AS build
RUN apt-get update && apt-get install -y --no-install-recommends musl-tools=1.2.5-3.1~deb13u1 && rm -rf /var/lib/apt/lists/*
WORKDIR /src/components/spreadsheets
COPY components/sdk-rust ../sdk-rust
COPY components/spreadsheets/Cargo.toml components/spreadsheets/Cargo.lock ./
COPY components/spreadsheets/backend backend
COPY components/spreadsheets/migrations migrations
RUN target="$(uname -m)-unknown-linux-musl" && rustup target add "$target" && \
    CC=musl-gcc cargo build --target "$target" --locked --release && \
    install -m 0555 "target/$target/release/fp-spreadsheets" /fp-spreadsheets

FROM scratch
COPY --from=build /fp-spreadsheets /usr/local/bin/fp-spreadsheets
USER 999:999
ENTRYPOINT ["/usr/local/bin/fp-spreadsheets"]
