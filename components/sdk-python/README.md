# FuzzyPeanut Python SDK

The Python SDK is independent of the first-party Rust implementation. Configure a pinned platform TLS CA, expected HTTPS origin and an authorized callback that supplies a scoped proof. The transport disables redirects and environment proxies.

Run the shared fixture with `python -m unittest discover -s tests` from this directory with the SDK on the import path. Build the independent wheel with `python -m pip wheel --no-deps .` inside the pinned development container. Package changes follow the public HTTP contract and independent SDK version.

Use the typed capability status and optional-contribution helper on decisions obtained from the trusted platform authority. Missing, unauthorized, unavailable, unsupported and degraded capabilities leave the contribution unavailable. A display decision grants no access to the capability. The caller still uses the capability's documented authorization contract.
