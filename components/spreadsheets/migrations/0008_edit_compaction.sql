CREATE TABLE workbook_edit_archive (
    organization text NOT NULL,
    workbook_id uuid NOT NULL,
    first_revision bigint NOT NULL,
    last_revision bigint NOT NULL,
    edits jsonb NOT NULL,
    CHECK (first_revision <= last_revision AND last_revision-first_revision < 16),
    PRIMARY KEY (organization,workbook_id,last_revision),
    FOREIGN KEY (organization,workbook_id) REFERENCES workbook (organization,id)
);
CREATE VIEW workbook_edit_history AS
SELECT organization,workbook_id,revision,actor,delta,changed_at
FROM workbook_edit
UNION ALL
SELECT a.organization,a.workbook_id,e.revision,e.actor,e.delta,e.changed_at
FROM workbook_edit_archive a
CROSS JOIN LATERAL jsonb_to_recordset(a.edits)
    AS e(revision bigint,actor uuid,delta jsonb,changed_at timestamptz);
REVOKE ALL ON workbook_edit_archive, workbook_edit_history FROM PUBLIC, fp_spreadsheets_runtime;
GRANT SELECT, INSERT ON workbook_edit_archive TO fp_spreadsheets_runtime;
GRANT SELECT ON workbook_edit_history TO fp_spreadsheets_runtime;
GRANT DELETE ON workbook_edit TO fp_spreadsheets_runtime;

CREATE FUNCTION workbook_edit_range(tenant text, book uuid, after_revision bigint, through_revision bigint)
RETURNS TABLE(revision bigint,actor uuid,delta jsonb,changed_at timestamptz)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
    SELECT e.revision,e.actor,e.delta,e.changed_at FROM public.workbook_edit e
    WHERE e.organization=tenant AND e.workbook_id=book AND e.revision>after_revision AND e.revision<=through_revision
    UNION ALL
    SELECT edit.revision,edit.actor,edit.delta,edit.changed_at
    FROM public.workbook_edit_archive archive
    CROSS JOIN LATERAL jsonb_to_recordset(archive.edits)
      AS edit(revision bigint,actor uuid,delta jsonb,changed_at timestamptz)
    WHERE archive.organization=tenant AND archive.workbook_id=book
      AND archive.last_revision>after_revision AND archive.first_revision<=through_revision
      AND edit.revision>after_revision AND edit.revision<=through_revision
$$;
REVOKE ALL ON FUNCTION workbook_edit_range(text,uuid,bigint,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workbook_edit_range(text,uuid,bigint,bigint) TO fp_spreadsheets_runtime;
