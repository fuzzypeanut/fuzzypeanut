FROM node@sha256:49f7adaf9f1574bc45c20ea317139b39a59d7e758d0e93745e112fd85cb42623 AS authority
WORKDIR /src
COPY components/documents/package.json components/documents/package-lock.json ./
RUN npm ci
COPY components/documents/src src
COPY components/documents/vite.authority.config.ts ./
RUN node node_modules/vite/bin/vite.js build --config vite.authority.config.ts

FROM rust@sha256:c0a38f5662afdb298898da1d70b909af4bda4e0acff2dc52aea6360a9b9c6956 AS build
RUN apt-get update && apt-get install -y --no-install-recommends musl-tools=1.2.5-3.1~deb13u1 && rm -rf /var/lib/apt/lists/*
WORKDIR /src/components/documents
COPY components/sdk-rust ../sdk-rust
COPY components/documents/Cargo.toml components/documents/Cargo.lock ./
COPY components/documents/backend backend
COPY --from=authority /src/dist-authority/authority.js backend/authority.js
COPY components/documents/migrations migrations
RUN target="$(uname -m)-unknown-linux-musl" && rustup target add "$target" && \
    CC=musl-gcc cargo build --target "$target" --locked --release && \
    install -m 0555 "target/$target/release/fp-documents" /fp-documents

FROM scratch
COPY --from=build /fp-documents /usr/local/bin/fp-documents
USER 999:999
ENTRYPOINT ["/usr/local/bin/fp-documents"]
