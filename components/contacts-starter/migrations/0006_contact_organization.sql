ALTER TABLE contact ADD COLUMN groups text[] NOT NULL DEFAULT '{}';
ALTER TABLE contact ADD COLUMN labels text[] NOT NULL DEFAULT '{}';
CREATE INDEX contact_groups ON contact USING gin (groups);
CREATE INDEX contact_labels ON contact USING gin (labels);

CREATE TABLE contact_bulk_mutation (
    organization text NOT NULL,
    actor uuid NOT NULL,
    request_id uuid NOT NULL,
    book_id uuid,
    action text NOT NULL,
    request_digest bytea NOT NULL,
    affected integer NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (organization,actor,request_id)
);
DO $$
DECLARE
    -- The runtime role: <database>_r when the deployment controller provisioned the database (PRD 0031),
    -- otherwise <database>_runtime for a database the operator provisioned with provision-db.sh.
    runtime name := coalesce((SELECT rolname FROM pg_roles WHERE rolname = current_database() || '_r'),
                             current_database() || '_runtime');
BEGIN
    EXECUTE format('REVOKE UPDATE, DELETE ON contact_bulk_mutation FROM %1$I', runtime);
END $$;
