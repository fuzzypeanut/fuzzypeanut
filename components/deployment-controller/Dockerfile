FROM rust@sha256:c0a38f5662afdb298898da1d70b909af4bda4e0acff2dc52aea6360a9b9c6956 AS build
WORKDIR /src
RUN apt-get update && apt-get install -y --no-install-recommends musl-tools=1.2.5-3.1~deb13u1 && rm -rf /var/lib/apt/lists/*
COPY Cargo.toml Cargo.lock ./
COPY src/ src/
RUN target="$(uname -m)-unknown-linux-musl" && \
    rustup target add "$target" && \
    CC=musl-gcc cargo build --target "$target" --locked --release && \
    install -m 0555 "target/$target/release/fp-deployment-controller" /fp-deployment-controller

FROM scratch
COPY --from=build /fp-deployment-controller /usr/local/bin/fp-deployment-controller
USER 999:999
ENTRYPOINT ["/usr/local/bin/fp-deployment-controller"]
