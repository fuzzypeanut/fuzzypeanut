# FuzzyPeanut Rust SDK

Use the typed resource reference with the versioned HTTPS platform API. Configure the expected HTTPS origin and a pinned platform CA. Obtain the scoped proof through the caller's authorized workload identity mechanism and supply a fresh proof for each call. The SDK disables redirects and environment proxies and provides no credential issuance or authorization bypass.

Use the workspace conformance fixture to check the resource wire shape with `cargo test --locked` in the pinned build container. Package the reusable client with `cargo package --locked`. The crate ships independently from Gateway and application implementations.

Use the typed capability status and optional-contribution helper on decisions obtained from the trusted platform authority. Missing, unauthorized, unavailable, unsupported and degraded capabilities leave the contribution unavailable. A display decision grants no access to the capability. The caller still uses the capability's documented authorization contract.
