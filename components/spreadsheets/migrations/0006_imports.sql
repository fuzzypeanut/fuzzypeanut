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
REVOKE ALL ON workbook_upload, workbook_upload_chunk FROM PUBLIC, fp_spreadsheets_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON workbook_upload TO fp_spreadsheets_runtime;
GRANT SELECT, INSERT, DELETE ON workbook_upload_chunk TO fp_spreadsheets_runtime;
