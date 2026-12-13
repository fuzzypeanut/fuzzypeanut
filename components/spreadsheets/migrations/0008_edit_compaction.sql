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
DO $$
DECLARE
    -- The runtime role: <database>_r when the deployment controller provisioned the database (PRD 0031),
    -- otherwise <database>_runtime for a database the operator provisioned with provision-db.sh.
    runtime name := coalesce((SELECT rolname FROM pg_roles WHERE rolname = current_database() || '_r'),
                             current_database() || '_runtime');
BEGIN
    EXECUTE format('REVOKE ALL ON workbook_edit_archive, workbook_edit_history FROM PUBLIC, %1$I', runtime);
    EXECUTE format('GRANT SELECT, INSERT ON workbook_edit_archive TO %1$I', runtime);
    EXECUTE format('GRANT SELECT ON workbook_edit_history TO %1$I', runtime);
    EXECUTE format('GRANT DELETE ON workbook_edit TO %1$I', runtime);
END $$;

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
DO $$
DECLARE
    -- The runtime role: <database>_r when the deployment controller provisioned the database (PRD 0031),
    -- otherwise <database>_runtime for a database the operator provisioned with provision-db.sh.
    runtime name := coalesce((SELECT rolname FROM pg_roles WHERE rolname = current_database() || '_r'),
                             current_database() || '_runtime');
BEGIN
    EXECUTE format('GRANT EXECUTE ON FUNCTION workbook_edit_range(text,uuid,bigint,bigint) TO %1$I', runtime);
END $$;
