CREATE TABLE device_credential (
    id uuid PRIMARY KEY,
    secret_digest bytea NOT NULL CHECK (octet_length(secret_digest)=32),
    account uuid NOT NULL REFERENCES canonical_user(id),
    account_generation bigint NOT NULL,
    provider text NOT NULL REFERENCES provider(id),
    provider_revision bigint NOT NULL,
    issuer text NOT NULL,
    subject text NOT NULL,
    organization text NOT NULL,
    protocol text NOT NULL CHECK (protocol IN ('carddav')),
    books text[] NOT NULL CHECK (cardinality(books) BETWEEN 1 AND 32),
    name text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    revoked_at timestamptz
);
CREATE INDEX device_credential_by_account ON device_credential(account,organization,protocol) WHERE revoked_at IS NULL;

CREATE TABLE device_credential_event (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    credential uuid NOT NULL REFERENCES device_credential(id),
    account uuid NOT NULL,
    organization text NOT NULL,
    action text NOT NULL CHECK (action IN ('issue','use','revoke')),
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
REVOKE UPDATE, DELETE ON device_credential_event FROM fp_identity_runtime;
REVOKE DELETE ON device_credential FROM fp_identity_runtime;
