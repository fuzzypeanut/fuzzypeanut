ALTER TABLE document ADD COLUMN collaboration_version bigint NOT NULL DEFAULT 0;
ALTER TABLE document ADD COLUMN collaboration_floor bigint NOT NULL DEFAULT 0;

CREATE TABLE document_step (
    organization text NOT NULL,
    document_id uuid NOT NULL,
    version bigint NOT NULL,
    client_id uuid NOT NULL,
    step jsonb NOT NULL,
    PRIMARY KEY (organization, document_id, version),
    FOREIGN KEY (organization, document_id) REFERENCES document (organization, id)
);

CREATE TABLE document_presence (
    organization text NOT NULL,
    document_id uuid NOT NULL,
    client_id uuid NOT NULL,
    actor uuid NOT NULL,
    version bigint NOT NULL,
    anchor integer NOT NULL,
    head integer NOT NULL,
    expires_at timestamptz NOT NULL,
    PRIMARY KEY (organization, document_id, client_id),
    FOREIGN KEY (organization, document_id) REFERENCES document (organization, id)
);
CREATE INDEX document_presence_expiration ON document_presence (organization, document_id, expires_at);

CREATE TABLE document_collaborator (
    organization text NOT NULL,
    document_id uuid NOT NULL,
    client_id uuid NOT NULL,
    actor uuid NOT NULL,
    last_seen timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (organization, document_id, client_id),
    FOREIGN KEY (organization, document_id) REFERENCES document (organization, id)
);
