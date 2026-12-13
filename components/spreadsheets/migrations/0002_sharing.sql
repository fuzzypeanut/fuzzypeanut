ALTER TABLE workbook ADD CONSTRAINT workbook_resource_identity UNIQUE (organization,id);

CREATE TABLE workbook_grant (
    organization text NOT NULL,
    workbook_id uuid NOT NULL,
    recipient uuid NOT NULL,
    role text NOT NULL CHECK (role IN ('viewer','commenter','editor')),
    PRIMARY KEY (organization,workbook_id,recipient),
    FOREIGN KEY (organization,workbook_id) REFERENCES workbook (organization,id)
);
CREATE TABLE workbook_group_grant (
    organization text NOT NULL,
    workbook_id uuid NOT NULL,
    group_id text NOT NULL,
    role text NOT NULL CHECK (role IN ('viewer','commenter','editor')),
    PRIMARY KEY (organization,workbook_id,group_id),
    FOREIGN KEY (organization,workbook_id) REFERENCES workbook (organization,id)
);
CREATE TABLE workbook_star (
    organization text NOT NULL,
    workbook_id uuid NOT NULL,
    actor uuid NOT NULL,
    PRIMARY KEY (organization,workbook_id,actor),
    FOREIGN KEY (organization,workbook_id) REFERENCES workbook (organization,id)
);
CREATE INDEX workbook_grant_recipient ON workbook_grant (organization,recipient,workbook_id);
CREATE INDEX workbook_group_grant_group ON workbook_group_grant (organization,group_id,workbook_id);
CREATE INDEX workbook_star_actor ON workbook_star (organization,actor,workbook_id);

CREATE FUNCTION workbook_role(tenant text, book uuid, account uuid, groups text[])
RETURNS text LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
    SELECT CASE WHEN w.actor=account THEN 'owner' ELSE (
        SELECT g.role FROM (
            SELECT role FROM public.workbook_grant
            WHERE organization=tenant AND workbook_id=book AND recipient=account
            UNION ALL
            SELECT role FROM public.workbook_group_grant
            WHERE organization=tenant AND workbook_id=book AND group_id=ANY(groups)
        ) g
        ORDER BY CASE g.role WHEN 'editor' THEN 3 WHEN 'commenter' THEN 2 ELSE 1 END DESC LIMIT 1
    ) END
    FROM public.workbook w WHERE w.organization=tenant AND w.id=book AND w.deleted_at IS NULL
$$;
REVOKE ALL ON FUNCTION workbook_role(text,uuid,uuid,text[]) FROM PUBLIC;
DO $$
DECLARE
    -- The runtime role: <database>_r when the deployment controller provisioned the database (PRD 0031),
    -- otherwise <database>_runtime for a database the operator provisioned with provision-db.sh.
    runtime name := coalesce((SELECT rolname FROM pg_roles WHERE rolname = current_database() || '_r'),
                             current_database() || '_runtime');
BEGIN
    EXECUTE format('GRANT EXECUTE ON FUNCTION workbook_role(text,uuid,uuid,text[]) TO %1$I', runtime);
    EXECUTE format('REVOKE ALL ON workbook_grant, workbook_group_grant, workbook_star FROM PUBLIC, %1$I', runtime);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON workbook_grant, workbook_group_grant TO %1$I', runtime);
    EXECUTE format('GRANT SELECT, INSERT, DELETE ON workbook_star TO %1$I', runtime);
END $$;
