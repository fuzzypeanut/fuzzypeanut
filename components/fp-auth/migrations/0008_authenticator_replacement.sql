CREATE TABLE authenticator_replacement (
    id uuid PRIMARY KEY,
    account_id uuid NOT NULL UNIQUE REFERENCES local_account(id),
    session_digest bytea NOT NULL CHECK (octet_length(session_digest) = 32),
    encrypted_totp bytea NOT NULL,
    expires_at timestamptz NOT NULL
);
CREATE INDEX authenticator_replacement_expiry ON authenticator_replacement(expires_at);

REVOKE ALL ON authenticator_replacement FROM PUBLIC,fp_fp_auth_runtime;
GRANT SELECT,INSERT,DELETE ON authenticator_replacement TO fp_fp_auth_runtime;
GRANT UPDATE (id,session_digest,encrypted_totp,expires_at) ON authenticator_replacement TO fp_fp_auth_runtime;
GRANT UPDATE (encrypted_totp) ON local_account TO fp_fp_auth_runtime;
