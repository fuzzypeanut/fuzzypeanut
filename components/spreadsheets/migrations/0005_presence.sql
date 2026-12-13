CREATE TABLE workbook_presence (
    organization text NOT NULL,
    workbook_id uuid NOT NULL,
    actor uuid NOT NULL,
    selection jsonb NOT NULL,
    expires_at timestamptz NOT NULL,
    PRIMARY KEY (organization,workbook_id,actor),
    FOREIGN KEY (organization,workbook_id) REFERENCES workbook (organization,id)
);
DO $$
DECLARE
    -- The runtime role: <database>_r when the deployment controller provisioned the database (PRD 0031),
    -- otherwise <database>_runtime for a database the operator provisioned with provision-db.sh.
    runtime name := coalesce((SELECT rolname FROM pg_roles WHERE rolname = current_database() || '_r'),
                             current_database() || '_runtime');
BEGIN
    EXECUTE format('REVOKE ALL ON workbook_presence FROM PUBLIC, %1$I', runtime);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON workbook_presence TO %1$I', runtime);
END $$;
