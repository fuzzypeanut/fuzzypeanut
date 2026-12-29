# Generic OIDC provider wrapper

The independently deployable Rust wrapper implements authorization-code flow with S256 PKCE, nonce, and one-time database-backed browser state. Bind exact provider issuer and subject in the canonical identity service. The wrapper delivers only a verified subject via its dedicated workload proof and returns the resulting platform session cookie. Upstream tokens stay inside the wrapper.

Provision the `oidc_wrapper` database with independent credentials. Run `fp-oidc-wrapper migrate` with the migration role, and serve using the runtime role with `FP_DATABASE_URL_FILE`, PostgreSQL CA and `/run/fp/tls.{crt,key}`. Configure `FP_BROWSER_ORIGIN`, `FP_OIDC_ISSUER`, `FP_OIDC_CLIENT_ID`, and the operator-approved connection address `FP_OIDC_APPROVED_IP`. The issuer, authorization, token and JWKS URLs must share the approved HTTPS origin. Provision a private CA through `FP_OIDC_CA_FILE` when needed. Pin the address out of band and update it through the operator boundary. Configure a confidential client's secret as a mounted file via `FP_OIDC_CLIENT_SECRET_FILE`. Register `/api/v1/auth/oidc/callback` on the approved browser origin as the exact redirect URI. Run `validate-config` before activation and schedule `prune-expired` for the state table.

The provider has six seconds in all to confirm a sign-in: for its discovery document, its keys and the exchange of the code. After that the callback answers `504` with `PROVIDER_TIMEOUT`, and nothing has reached Identity. Identity has what is left of nine seconds, for each request at most three; accepting an invitation takes two requests. So the callback ends before the ten seconds that the Gateway waits. When Identity gives no answer, the callback answers `502` with `RESULT_UNKNOWN`, because the change may have taken effect.

A callback that comes again within a minute with the cookie of its used flow, for example after a reload during the wait, is refused with `401` and the header `x-fp-flow-result: used`. The browser did not get the first answer, so the Gateway says that the result is not known. The adapter keeps this in memory; after a restart it refuses such a callback like an unknown one.

Set `FP_IDENTITY_ORIGIN` and `FP_IDENTITY_CA_FILE` for the private identity connection. Configure `FP_PROVIDER_ID`, `FP_PROOF_ISSUER` and `FP_PROOF_PRIVATE_KEY_FILE` for a dedicated `identity:establish` issuer. Provision the binding and enable the provider through the identity operator.

The administrative Shell can stage and activate the deployment-approved OIDC profile when the administrative Gateway's federation configuration sets `providerAdministration`, the adapter sets `FP_OIDC_PROVIDER_ADMINISTRATION=1`, and Identity admits the corresponding `identity:activate-provider` and `identity:record-provider-test` signer scopes. Grant `platform.authentication.providers.configure` and `platform.authentication.providers.activate` on the administering organization. The existing sign-in policy permission governs starting the browser test.

The adapter reports a stable profile ID: a name-based UUID over its provider ID, catalog profile name, issuer, endpoint and credential references and client ID. The same configuration yields the same ID across restarts; any change to those fields yields a new one, which invalidates earlier sign-in tests and shows the registration as changed until an administrator stages it again.

Run one adapter per approved profile, each with its own provider ID, proof issuer and database. The Gateway lists every adapter, and the administrative Shell reviews, stages, tests and activates each profile by provider ID. Packaging: the [Compose fragment](../deploy/oidc.compose.yaml), run once per profile, and `oidcProviders` in the [suite chart](../deploy/helm/suite/values.yaml).

With `FP_OIDC_ACCOUNT_LINKING=1` the adapter also serves `/internal/v1/oidc/migrate/begin`. Its callback submits the verified subject to Identity under the `identity:migrate-federated-account` scope, bound to the initiating session; see [binding migration](../../docs/identity-providers.md).

Staging registers the pinned profile as disabled. The browser supplies no issuer, network address, TLS root, client ID, or secret. After successful authorization-code validation, Identity records a ten-minute result for the administrator's session, disabled provider revision, and running adapter profile. Activation requires separate confirmation and consumes the result. A restart or profile change requires a fresh test. Registered provider bindings and organization policy continue to govern normal sign-in.

Alternatively, mount a deployment-approved JSON catalog and set `FP_OIDC_PROFILE_CATALOG_FILE` to its path and `FP_OIDC_PROFILE` to the selected profile name. The catalog supplies the same generic adapter configuration without vendor-specific code.

```json
{
  "endpoints": {
    "household-oidc": {
      "issuer": "https://identity.example/oidc",
      "address": "192.0.2.17",
      "caFile": "/run/fp/oidc-ca.pem"
    }
  },
  "credentials": {
    "oidc-client": "/run/secrets/oidc-client"
  },
  "profiles": {
    "household": {
      "endpointRef": "household-oidc",
      "clientId": "fuzzypeanut",
      "credentialRef": "oidc-client"
    }
  }
}
```

Omit `credentialRef` for a public client and `caFile` to use standard TLS roots. Credential references resolve to absolute file paths in the adapter's deployment. The Shell shows approved aliases during staging. The adapter retains the pinned address, credential path and secret, and uses the same issuer and origin checks for discovery and token exchange. An operator updates the mounted catalog or selects a different profile before restarting the adapter. The new process must complete a fresh browser sign-in test before activation.

## Installation without fp_auth (PRD 0041)

When the installation selects an external provider, two adapters serve the same profile, one per Shell origin. They share one provider ID, proof issuer, proof key and database, because Identity admits one asserting workload per provider. Each adds two routes:

- `/internal/v1/oidc/invitation/begin` accepts a bootstrap, organization or recovery invitation. Its callback submits the verified subject and the invitation digest to Identity under `identity:accept-federated-invitation`.
- `/internal/v1/oidc/step-up/begin` requests a fresh sign-in (`prompt=login`, `max_age=300`, and the `acr` value in `FP_OIDC_STEP_UP_ACR` when set). Its callback submits the verified `auth_time` and `acr` under `identity:step-up-account-administrators`. Identity refuses an `auth_time` older than 300 seconds with `STEP_UP_REQUIRED`. The result reports whether the ID token showed multi-factor authentication (`mfa`, two or more `amr` methods, or the required `acr`), so the administrative Shell can warn when it did not.
