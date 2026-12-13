CREATE TABLE contact (
    organization text NOT NULL,
    actor uuid NOT NULL,
    id uuid NOT NULL,
    name text NOT NULL,
    email text NOT NULL,
    telephone text NOT NULL,
    revision bigint NOT NULL DEFAULT 1,
    PRIMARY KEY (organization, actor, id)
);

CREATE TABLE contact_mutation (
    organization text NOT NULL,
    actor uuid NOT NULL,
    request_id uuid NOT NULL,
    action text NOT NULL,
    contact_id uuid NOT NULL,
    request_digest bytea NOT NULL,
    status smallint NOT NULL,
    result jsonb,
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (organization, actor, request_id)
);
DO $$
DECLARE
    -- The runtime role: <database>_r when the deployment controller provisioned the database (PRD 0031),
    -- otherwise <database>_runtime for a database the operator provisioned with provision-db.sh.
    runtime name := coalesce((SELECT rolname FROM pg_roles WHERE rolname = current_database() || '_r'),
                             current_database() || '_runtime');
BEGIN
    EXECUTE format('REVOKE UPDATE, DELETE ON contact_mutation FROM %1$I', runtime);
END $$;

CREATE TABLE contact_cursor (
    id uuid PRIMARY KEY,
    organization text NOT NULL,
    actor uuid NOT NULL,
    after_id uuid NOT NULL,
    expires_at timestamptz NOT NULL DEFAULT (clock_timestamp() + interval '15 minutes')
);
CREATE INDEX contact_cursor_expiry ON contact_cursor (expires_at);
