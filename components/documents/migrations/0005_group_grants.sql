CREATE TABLE document_group_grant (
    organization text NOT NULL,
    document_id uuid NOT NULL,
    group_id text NOT NULL,
    role text NOT NULL CHECK (role IN ('editor', 'commenter', 'viewer')),
    PRIMARY KEY (organization, document_id, group_id),
    FOREIGN KEY (organization, document_id) REFERENCES document (organization, id)
);
CREATE INDEX document_group_lookup ON document_group_grant (organization, group_id, document_id);

ALTER TABLE document_presence ADD COLUMN authorization_revision bigint;

CREATE FUNCTION document_role(tenant text, target uuid, caller uuid, groups text[])
RETURNS text LANGUAGE sql STABLE AS $$
    SELECT candidate.role FROM (
        SELECT document_role(tenant,target,caller) AS role
        UNION ALL
        SELECT g.role FROM document_group_grant g JOIN document d
          ON (d.organization,d.id)=(g.organization,g.document_id)
         WHERE g.organization=tenant AND g.document_id=target
           AND g.group_id=ANY(groups) AND d.deleted_at IS NULL
    ) candidate WHERE candidate.role IS NOT NULL
    ORDER BY array_position(ARRAY['owner','editor','commenter','viewer'],candidate.role) LIMIT 1
$$;
