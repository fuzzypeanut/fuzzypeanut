CREATE TABLE canonical_user (
    id uuid PRIMARY KEY,
    display_name varchar(160) NOT NULL CHECK (display_name <> ''),
    enabled boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE provider (
    id varchar(128) PRIMARY KEY,
    issuer varchar(512) NOT NULL,
    asserting_workload varchar(128) NOT NULL,
    enabled boolean NOT NULL DEFAULT false,
    revision bigint NOT NULL DEFAULT 0,
    UNIQUE (id, issuer)
);

CREATE TABLE identity_binding (
    issuer varchar(512) NOT NULL,
    subject varchar(255) NOT NULL,
    provider_id varchar(128) NOT NULL,
    user_id uuid NOT NULL REFERENCES canonical_user(id),
    enabled boolean NOT NULL DEFAULT true,
    PRIMARY KEY (issuer, subject),
    FOREIGN KEY (provider_id, issuer) REFERENCES provider(id, issuer)
);
CREATE INDEX identity_binding_user ON identity_binding(user_id);

CREATE TABLE consumed_proof (
    workload varchar(128) NOT NULL,
    jti varchar(128) NOT NULL,
    expires_at timestamptz NOT NULL,
    PRIMARY KEY (workload, jti)
);
CREATE INDEX consumed_proof_expiry ON consumed_proof(expires_at);

CREATE TABLE platform_session (
    digest bytea PRIMARY KEY CHECK (octet_length(digest) = 32),
    user_id uuid NOT NULL REFERENCES canonical_user(id),
    provider_id varchar(128) NOT NULL,
    issuer varchar(512) NOT NULL,
    subject varchar(255) NOT NULL,
    provider_revision bigint NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    revoked_at timestamptz,
    FOREIGN KEY (provider_id, issuer) REFERENCES provider(id, issuer),
    FOREIGN KEY (issuer, subject) REFERENCES identity_binding(issuer, subject)
);
CREATE INDEX platform_session_expiry ON platform_session(expires_at);

CREATE TABLE identity_operator_journal (
    id uuid PRIMARY KEY,
    action varchar(64) NOT NULL,
    actor varchar(128) NOT NULL,
    user_id uuid REFERENCES canonical_user(id),
    provider_id varchar(128) REFERENCES provider(id),
    created_at timestamptz NOT NULL DEFAULT now()
);

REVOKE ALL ON canonical_user, provider, identity_binding, consumed_proof, platform_session,
    identity_operator_journal, _sqlx_migrations FROM PUBLIC, fp_identity_runtime;
GRANT SELECT ON canonical_user, provider, identity_binding, platform_session TO fp_identity_runtime;
GRANT INSERT ON consumed_proof, platform_session TO fp_identity_runtime;
GRANT UPDATE (revoked_at) ON platform_session TO fp_identity_runtime;
