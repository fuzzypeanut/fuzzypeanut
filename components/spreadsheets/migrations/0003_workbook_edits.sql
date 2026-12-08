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
REVOKE ALL ON workbook_edit FROM PUBLIC, fp_spreadsheets_runtime;
GRANT SELECT, INSERT ON workbook_edit TO fp_spreadsheets_runtime;
