CREATE TABLE contact_merge (
    organization text NOT NULL,
    owner uuid NOT NULL,
    actor uuid NOT NULL,
    request_id uuid NOT NULL,
    book_id uuid,
    source_id uuid NOT NULL,
    target_id uuid NOT NULL,
    request_digest bytea NOT NULL,
    revision bigint NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (organization,actor,request_id),
    UNIQUE (organization,owner,source_id),
    CHECK (source_id <> target_id)
);
DO $$
DECLARE
    -- The runtime role: <database>_r when the deployment controller provisioned the database (PRD 0031),
    -- otherwise <database>_runtime for a database the operator provisioned with provision-db.sh.
    runtime name := coalesce((SELECT rolname FROM pg_roles WHERE rolname = current_database() || '_r'),
                             current_database() || '_runtime');
BEGIN
    EXECUTE format('REVOKE UPDATE, DELETE ON contact_merge FROM %1$I', runtime);
END $$;
CREATE INDEX contact_email_matching ON contact (organization,actor,book_id,lower(email),id) WHERE email <> '';
