FROM rust@sha256:c0a38f5662afdb298898da1d70b909af4bda4e0acff2dc52aea6360a9b9c6956 AS build
RUN apt-get update && apt-get install -y --no-install-recommends musl-tools=1.2.5-3.1~deb13u1 && rm -rf /var/lib/apt/lists/*
WORKDIR /src/components/contacts-starter
COPY components/sdk-rust /src/components/sdk-rust
COPY components/contacts-starter/Cargo.toml components/contacts-starter/Cargo.lock ./
RUN mkdir src && printf "fn main() {}\n" >src/main.rs
RUN target="$(uname -m)-unknown-linux-musl" && rustup target add "$target" && \
    CC=musl-gcc cargo build --target "$target" --locked --release
COPY components/contacts-starter/src src
COPY components/contacts-starter/migrations migrations
RUN target="$(uname -m)-unknown-linux-musl" && touch src/main.rs && \
    CC=musl-gcc cargo build --target "$target" --locked --release && \
    install -m 0555 "target/$target/release/fp-contacts-starter" /fp-contacts-starter

FROM scratch
COPY --from=build /fp-contacts-starter /usr/local/bin/fp-contacts-starter
USER 999:999
ENTRYPOINT ["/usr/local/bin/fp-contacts-starter"]
