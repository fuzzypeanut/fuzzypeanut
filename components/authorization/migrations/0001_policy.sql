CREATE TABLE organization_policy (
    organization_id varchar(128) PRIMARY KEY,
    revision bigint NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
    snapshot jsonb NOT NULL
);

CREATE TABLE policy_operator_journal (
    organization_id varchar(128) NOT NULL,
    revision bigint NOT NULL,
    actor varchar(128) NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, revision)
);

REVOKE ALL ON organization_policy,policy_operator_journal,_sqlx_migrations
    FROM PUBLIC,fp_authorization_runtime;
GRANT SELECT ON organization_policy TO fp_authorization_runtime;
