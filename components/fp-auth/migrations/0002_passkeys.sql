CREATE TABLE passkey_challenge (
    id uuid PRIMARY KEY,
    purpose varchar(16) NOT NULL CHECK (purpose IN ('enroll','authenticate')),
    account_id uuid REFERENCES local_account(id),
    state jsonb NOT NULL,
    expires_at timestamptz NOT NULL DEFAULT (clock_timestamp() + interval '3 minutes')
);
CREATE INDEX passkey_challenge_expiry ON passkey_challenge(expires_at);

CREATE TABLE passkey_credential (
    id bytea PRIMARY KEY CHECK (octet_length(id) BETWEEN 1 AND 1024),
    account_id uuid NOT NULL REFERENCES local_account(id),
    credential jsonb NOT NULL
);

REVOKE ALL ON passkey_challenge,passkey_credential FROM PUBLIC,fp_fp_auth_runtime;
GRANT SELECT,INSERT,DELETE ON passkey_challenge TO fp_fp_auth_runtime;
GRANT SELECT,INSERT ON passkey_credential TO fp_fp_auth_runtime;
GRANT UPDATE (credential) ON passkey_credential TO fp_fp_auth_runtime;
