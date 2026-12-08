CREATE UNIQUE INDEX document_identity ON document (organization, id);
CREATE INDEX document_recent ON document (organization, actor, updated_at DESC, id DESC)
    WHERE deleted_at IS NULL;
CREATE INDEX document_name ON document (organization, actor, lower(title), id)
    WHERE deleted_at IS NULL;

CREATE TABLE document_grant (
    organization text NOT NULL,
    document_id uuid NOT NULL,
    recipient uuid NOT NULL,
    role text NOT NULL CHECK (role IN ('editor', 'commenter', 'viewer')),
    PRIMARY KEY (organization, document_id, recipient),
    FOREIGN KEY (organization, document_id) REFERENCES document (organization, id)
);
CREATE INDEX document_shared_with ON document_grant (organization, recipient, document_id);

CREATE TABLE document_star (
    organization text NOT NULL,
    document_id uuid NOT NULL,
    actor uuid NOT NULL,
    PRIMARY KEY (organization, actor, document_id),
    FOREIGN KEY (organization, document_id) REFERENCES document (organization, id)
);

CREATE FUNCTION document_role(tenant text, target uuid, caller uuid)
RETURNS text LANGUAGE sql STABLE AS $$
    SELECT CASE WHEN d.actor = caller THEN 'owner' ELSE g.role END
      FROM document d LEFT JOIN document_grant g
        ON g.organization = d.organization AND g.document_id = d.id AND g.recipient = caller
     WHERE d.organization = tenant AND d.id = target AND d.deleted_at IS NULL
$$;

ALTER TABLE document_revision ADD COLUMN changed_by uuid;
UPDATE document_revision SET changed_by=actor;
ALTER TABLE document_revision ALTER COLUMN changed_by SET NOT NULL;

CREATE TABLE document_comment (
    organization text NOT NULL,
    document_id uuid NOT NULL,
    id text NOT NULL,
    position bigint GENERATED ALWAYS AS IDENTITY,
    version bigint NOT NULL DEFAULT 1,
    data jsonb NOT NULL,
    PRIMARY KEY (organization, document_id, id),
    FOREIGN KEY (organization, document_id) REFERENCES document (organization, id)
);
CREATE INDEX document_comment_list ON document_comment (organization, document_id, position);
