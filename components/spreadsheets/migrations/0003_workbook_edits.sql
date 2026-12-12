ALTER TABLE workbook ADD COLUMN checkpoint_revision bigint NOT NULL DEFAULT 1;
UPDATE workbook SET checkpoint_revision=revision;
ALTER TABLE workbook ADD CHECK (checkpoint_revision BETWEEN 1 AND revision);

CREATE TABLE workbook_edit (
    organization text NOT NULL,
    workbook_id uuid NOT NULL,
    revision bigint NOT NULL CHECK (revision>1),
    actor uuid NOT NULL,
    delta jsonb NOT NULL,
    changed_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (organization,workbook_id,revision),
    FOREIGN KEY (organization,workbook_id) REFERENCES workbook (organization,id)
);
DO $$
DECLARE
    -- The runtime role: <database>_r when the deployment controller provisioned the database (PRD 0031),
    -- otherwise <database>_runtime for a database the operator provisioned with provision-db.sh.
    runtime name := coalesce((SELECT rolname FROM pg_roles WHERE rolname = current_database() || '_r'),
                             current_database() || '_runtime');
BEGIN
    EXECUTE format('REVOKE ALL ON workbook_edit FROM PUBLIC, %1$I', runtime);
    EXECUTE format('GRANT SELECT, INSERT ON workbook_edit TO %1$I', runtime);
END $$;
