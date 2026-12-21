# Rewrites a component Dockerfile for a local source build; the checkout is never changed.
#
#   awk -v jobs=N [-v cache=0] -f rust-build.awk Dockerfile >copy
#
# Every build stage gets CARGO_BUILD_JOBS=N, replacing any the Dockerfile sets. Every RUN that invokes Cargo gets two
# BuildKit cache mounts shared by all components: the Cargo registry, and the stage's target directory, so third-party
# crates are downloaded and compiled once per toolchain, feature set and target rather than once per image. Cargo keys
# those crates by a hash of their version, features and compiler. Local crates (the component and the Rust SDK) are
# fingerprinted by modification time instead, so the RUN first touches every source file copied under /src, where
# every Rust build stage works: local crates always rebuild, and a cached artifact never stands in for changed source.
# `docker builder prune` removes both caches. Cache mounts need BuildKit; cache=0 leaves them out for the legacy
# builder and only limits jobs.
BEGIN { if (jobs !~ /^[1-9][0-9]*$/) { print "rust-build.awk: jobs must be a positive integer" > "/dev/stderr"; exit 2 } }
/^FROM / { workdir = "/" }
/^WORKDIR / { workdir = ($2 ~ /^\//) ? $2 : workdir "/" $2 }
# A Cargo RUN outside /src, such as `cargo install` of a build tool before the stage's WORKDIR, keeps its own layer.
cache != "0" && workdir ~ /^\/src/ && /^RUN .*cargo |^RUN target=/ {
    sub(/\/$/, "", workdir)
    sub(/^RUN /, "RUN --mount=type=cache,id=fp-cargo-registry,target=/usr/local/cargo/registry,sharing=locked" \
        " --mount=type=cache,id=fp-cargo-target,target=" workdir "/target,sharing=locked" \
        " find /src -path '*/target' -prune -o -type f -exec touch {} + \\&\\& ")
}
# A Dockerfile that fixes its own job count (the application repositories set 4) gets the installer's instead.
/^ENV CARGO_BUILD_JOBS=/ { next }
{ print }
/^FROM .* AS / { print "ENV CARGO_BUILD_JOBS=" jobs }
