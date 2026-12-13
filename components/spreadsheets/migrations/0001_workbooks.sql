CREATE TABLE workbook (
    organization text NOT NULL,
    actor uuid NOT NULL,
    id uuid NOT NULL,
    title text NOT NULL,
    content jsonb NOT NULL,
    revision bigint NOT NULL CHECK (revision > 0),
    updated_at timestamptz NOT NULL DEFAULT now(),
    deleted_at timestamptz,
    PRIMARY KEY (organization, actor, id)
);
CREATE INDEX workbook_listing ON workbook (organization, actor, updated_at DESC, id DESC) WHERE deleted_at IS NULL;
CREATE INDEX workbook_name ON workbook (organization, actor, lower(title), id) WHERE deleted_at IS NULL;
CREATE TABLE workbook_revision (
    organization text NOT NULL,
    actor uuid NOT NULL,
    workbook_id uuid NOT NULL,
    revision bigint NOT NULL,
    title text NOT NULL,
    content jsonb NOT NULL,
    changed_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (organization, actor, workbook_id, revision),
    FOREIGN KEY (organization, actor, workbook_id) REFERENCES workbook (organization, actor, id)
);
CREATE TABLE workbook_mutation (
    organization text NOT NULL,
    actor uuid NOT NULL,
    request_id uuid NOT NULL,
    workbook_id uuid NOT NULL,
    request_hash bytea NOT NULL,
    action text NOT NULL,
    response jsonb NOT NULL,
    audit_id uuid UNIQUE NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT now(),
    audit_delivered_at timestamptz,
    PRIMARY KEY (organization, actor, request_id)
);
CREATE INDEX workbook_undelivered ON workbook_mutation (organization, occurred_at, audit_id) WHERE audit_delivered_at IS NULL;
DO $$
DECLARE
    -- The runtime role: <database>_r when the deployment controller provisioned the database (PRD 0031),
    -- otherwise <database>_runtime for a database the operator provisioned with provision-db.sh.
    runtime name := coalesce((SELECT rolname FROM pg_roles WHERE rolname = current_database() || '_r'),
                             current_database() || '_runtime');
BEGIN
    EXECUTE format('REVOKE ALL ON workbook, workbook_revision, workbook_mutation, _sqlx_migrations FROM PUBLIC, %1$I', runtime);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON workbook TO %1$I', runtime);
    EXECUTE format('GRANT SELECT, INSERT ON workbook_revision TO %1$I', runtime);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE (audit_delivered_at) ON workbook_mutation TO %1$I', runtime);
END $$;
