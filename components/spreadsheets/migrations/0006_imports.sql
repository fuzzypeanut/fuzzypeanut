CREATE TABLE workbook_upload (
    organization text NOT NULL,
    actor uuid NOT NULL,
    id uuid NOT NULL,
    received integer NOT NULL DEFAULT 0 CHECK (received BETWEEN 0 AND 25165824),
    completed boolean NOT NULL DEFAULT false,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (organization,actor,id)
);
CREATE TABLE workbook_upload_chunk (
    organization text NOT NULL,
    actor uuid NOT NULL,
    upload_id uuid NOT NULL,
    offset_bytes integer NOT NULL,
    body bytea NOT NULL CHECK (octet_length(body) BETWEEN 1 AND 524288),
    PRIMARY KEY (organization,actor,upload_id,offset_bytes),
    FOREIGN KEY (organization,actor,upload_id) REFERENCES workbook_upload (organization,actor,id) ON DELETE CASCADE
);
DO $$
DECLARE
    -- The runtime role: <database>_r when the deployment controller provisioned the database (PRD 0031),
    -- otherwise <database>_runtime for a database the operator provisioned with provision-db.sh.
    runtime name := coalesce((SELECT rolname FROM pg_roles WHERE rolname = current_database() || '_r'),
                             current_database() || '_runtime');
BEGIN
    EXECUTE format('REVOKE ALL ON workbook_upload, workbook_upload_chunk FROM PUBLIC, %1$I', runtime);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON workbook_upload TO %1$I', runtime);
    EXECUTE format('GRANT SELECT, INSERT, DELETE ON workbook_upload_chunk TO %1$I', runtime);
END $$;
