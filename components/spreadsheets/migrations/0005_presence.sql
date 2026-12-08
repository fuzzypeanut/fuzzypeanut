CREATE TABLE workbook_presence (
    organization text NOT NULL,
    workbook_id uuid NOT NULL,
    actor uuid NOT NULL,
    selection jsonb NOT NULL,
    expires_at timestamptz NOT NULL,
    PRIMARY KEY (organization,workbook_id,actor),
    FOREIGN KEY (organization,workbook_id) REFERENCES workbook (organization,id)
);
REVOKE ALL ON workbook_presence FROM PUBLIC, fp_spreadsheets_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON workbook_presence TO fp_spreadsheets_runtime;
