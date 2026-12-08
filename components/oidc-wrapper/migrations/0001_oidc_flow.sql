CREATE TABLE authentication_flow (
    state_digest bytea PRIMARY KEY CHECK (octet_length(state_digest) = 32),
    nonce text NOT NULL,
    verifier text NOT NULL,
    expires_at timestamptz NOT NULL DEFAULT (clock_timestamp() + interval '5 minutes')
);
CREATE INDEX authentication_flow_expiry ON authentication_flow(expires_at);

REVOKE ALL ON authentication_flow,_sqlx_migrations FROM PUBLIC,fp_oidc_wrapper_runtime;
GRANT SELECT,INSERT,DELETE ON authentication_flow TO fp_oidc_wrapper_runtime;
