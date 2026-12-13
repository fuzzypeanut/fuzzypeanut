CREATE TABLE address_book (
    organization text NOT NULL,
    id uuid NOT NULL,
    owner uuid NOT NULL,
    name text NOT NULL,
    access text NOT NULL CHECK (access IN ('private','view','edit')),
    revision bigint NOT NULL DEFAULT 1,
    PRIMARY KEY (organization,id),
    UNIQUE (organization,id,owner)
);
CREATE INDEX address_book_visible ON address_book (organization,access,owner,name,id);

ALTER TABLE contact ADD COLUMN book_id uuid;
ALTER TABLE contact ADD FOREIGN KEY (organization,book_id,actor) REFERENCES address_book (organization,id,owner);
CREATE INDEX contact_book_name_page ON contact (organization,actor,book_id,lower(name),id);
CREATE INDEX contact_book_recent_page ON contact (organization,actor,book_id,edited_at DESC,id DESC);

CREATE TABLE address_book_mutation (
    organization text NOT NULL,
    actor uuid NOT NULL,
    request_id uuid NOT NULL,
    book_id uuid NOT NULL,
    action text NOT NULL CHECK (action IN ('create','edit')),
    request_digest bytea NOT NULL,
    result jsonb NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (organization,actor,request_id)
);
DO $$
DECLARE
    -- The runtime role: <database>_r when the deployment controller provisioned the database (PRD 0031),
    -- otherwise <database>_runtime for a database the operator provisioned with provision-db.sh.
    runtime name := coalesce((SELECT rolname FROM pg_roles WHERE rolname = current_database() || '_r'),
                             current_database() || '_runtime');
BEGIN
    EXECUTE format('REVOKE UPDATE, DELETE ON address_book_mutation FROM %1$I', runtime);
END $$;
