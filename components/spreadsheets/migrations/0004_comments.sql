CREATE TABLE workbook_thread (
    organization text NOT NULL,
    workbook_id uuid NOT NULL,
    id uuid NOT NULL,
    sheet text NOT NULL,
    anchor jsonb NOT NULL,
    author uuid NOT NULL,
    body text NOT NULL,
    resolved boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (organization,workbook_id,id),
    FOREIGN KEY (organization,workbook_id) REFERENCES workbook (organization,id)
);
CREATE INDEX workbook_thread_sheet ON workbook_thread (organization,workbook_id,sheet,created_at);
CREATE TABLE workbook_reply (
    organization text NOT NULL,
    workbook_id uuid NOT NULL,
    thread_id uuid NOT NULL,
    id uuid NOT NULL,
    author uuid NOT NULL,
    body text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (organization,workbook_id,thread_id,id),
    FOREIGN KEY (organization,workbook_id,thread_id) REFERENCES workbook_thread (organization,workbook_id,id)
);
REVOKE ALL ON workbook_thread, workbook_reply FROM PUBLIC, fp_spreadsheets_runtime;
GRANT SELECT, INSERT, UPDATE (resolved) ON workbook_thread TO fp_spreadsheets_runtime;
GRANT SELECT, INSERT ON workbook_reply TO fp_spreadsheets_runtime;
