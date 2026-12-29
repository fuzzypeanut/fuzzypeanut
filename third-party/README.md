# Third-party source

FuzzyPeanut takes its dependencies from their package registries. This directory is the exception.

## sqlx-core

`sqlx-core/` is [sqlx-core 0.8.6](https://crates.io/crates/sqlx-core/0.8.6) (MIT OR Apache-2.0) as published, SHA-256
`ee6798b1838b6a0f69c007c133b8df5866302197e404e8b6ee8ed3e3a5e68dc6`, with two functions as they are in sqlx-core 0.9.1:

- `StdSocket::poll_ready` in `src/net/tls/util.rs`. Over TLS, 0.8.6 can stop in the middle of a large statement. If the
  connection takes more data at the moment when sqlx begins to wait for that, sqlx waits only for an answer, while
  PostgreSQL waits for the rest of the statement. The request or task then never ends. With the race forced by a delay,
  statements from 128 KiB on hung, and none did with the corrected function.
- `RustlsSocket::poll_flush` in `src/net/tls/tls_rustls.rs`. In 0.8.6, flushing waits for PostgreSQL to send something,
  even with nothing left to write. Closing a connection after an error flushes first and could wait for ever.

No 0.8 release has these corrections.

**How it is used.** The services here and the applications in their own repositories take it from this repository, at a fixed
commit, as the applications take the Rust SDK:

```toml
[patch.crates-io]
sqlx-core = { git = "https://github.com/fuzzypeanut/fuzzypeanut", rev = "<commit>" }
```

The service images are built from the directory of their component, so they cannot use a path. A crate from a path would
also be missing from the license notices. The commit has to stay reachable: a branch that contains it is merged with a merge
commit, not squashed or rebased.

**Check.** `bash tools/distribution/check-sqlx-core.sh` compares the copy with the published crate, and the two
functions with sqlx-core 0.9.1. `sqlx-core.patch` is the only difference that it accepts.

**When it goes away.** With the change to sqlx 0.9.1 or later in all repositories: remove the `[patch.crates-io]` entries,
this copy, its check and its entries in `REUSE.toml`, `THIRD_PARTY_NOTICES.md` and `docs/licenses/README.md`.
