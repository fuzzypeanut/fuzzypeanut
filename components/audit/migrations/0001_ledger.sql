CREATE TABLE audit_record (
    organization varchar(128) NOT NULL,
    sequence bigint NOT NULL CHECK (sequence BETWEEN 1 AND 9007199254740991),
    issuer varchar(128) NOT NULL,
    event_id uuid NOT NULL,
    payload jsonb NOT NULL,
    prior_digest bytea NOT NULL CHECK (octet_length(prior_digest) = 32),
    digest bytea NOT NULL CHECK (octet_length(digest) = 32),
    PRIMARY KEY (organization, sequence),
    UNIQUE (organization, issuer, event_id)
);

REVOKE ALL ON audit_record FROM PUBLIC;
REVOKE ALL ON audit_record, _sqlx_migrations FROM fp_audit_runtime;
GRANT SELECT, INSERT ON audit_record TO fp_audit_runtime;
GRANT SELECT ON _sqlx_migrations TO fp_audit_runtime;
