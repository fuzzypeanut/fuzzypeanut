CREATE TABLE document (
    organization text NOT NULL,
    actor uuid NOT NULL,
    id uuid NOT NULL,
    title text NOT NULL,
    content jsonb NOT NULL,
    revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    deleted_at timestamptz,
    PRIMARY KEY (organization, actor, id)
);
CREATE INDEX document_list ON document (organization, actor, id) WHERE deleted_at IS NULL;

CREATE TABLE document_revision (
    organization text NOT NULL,
    actor uuid NOT NULL,
    document_id uuid NOT NULL,
    version bigint NOT NULL,
    title text NOT NULL,
    content jsonb NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (organization, actor, document_id, version),
    FOREIGN KEY (organization, actor, document_id) REFERENCES document (organization, actor, id)
);
REVOKE UPDATE, DELETE ON document_revision FROM fp_documents_runtime;

CREATE TABLE document_mutation (
    organization text NOT NULL,
    actor uuid NOT NULL,
    request_id uuid NOT NULL,
    document_id uuid NOT NULL,
    action text NOT NULL,
    request_digest bytea NOT NULL,
    status smallint NOT NULL,
    result jsonb NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (organization, actor, request_id)
);
REVOKE UPDATE, DELETE ON document_mutation FROM fp_documents_runtime;
