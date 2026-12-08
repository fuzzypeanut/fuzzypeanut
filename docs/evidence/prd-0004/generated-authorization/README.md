# Generated workload authorization clients

The Rust and Python SDKs use their pinned-origin HTTPS transports. The TypeScript `@fuzzypeanut/sdk/authorization` subpath accepts the caller's workload transport. Applications running in the browser continue to use their same-origin platform session. The generated client grants no authorization by itself.

From the repository root, run `python -B contracts/conformance/generate_authorization.py --check` in the pinned Python container and `bash contracts/conformance/run-sdk-https.sh` against the shared disposable fixture. The tests exercised the generated route, valid decisions, an invalid successful response and rejected proof through real HTTPS. The synthetic authority returns deterministic results. [HTTPS conformance](https.txt) · [OpenAPI validation](openapi.txt) · [TypeScript package](typescript-package.txt) · [Python unit tests](python-unit.txt)
