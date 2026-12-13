CREATE TABLE office_create (
    organization text NOT NULL,
    actor uuid NOT NULL,
    request uuid NOT NULL,
    title text NOT NULL,
    resource uuid NOT NULL,
    PRIMARY KEY (organization, actor, request)
);

CREATE TABLE office_import (
    organization text NOT NULL,
    actor uuid NOT NULL,
    id uuid NOT NULL,
    name text NOT NULL,
    content_type text NOT NULL,
    title text NOT NULL,
    size integer NOT NULL CHECK (size BETWEEN 1 AND 8388608),
    received integer NOT NULL DEFAULT 0 CHECK (received BETWEEN 0 AND size),
    resource uuid,
    expires_at timestamptz NOT NULL DEFAULT now() + interval '24 hours',
    PRIMARY KEY (organization, actor, id)
);

CREATE INDEX office_import_expiration ON office_import (expires_at);

CREATE TABLE office_import_chunk (
    organization text NOT NULL,
    actor uuid NOT NULL,
    id uuid NOT NULL,
    offset_bytes integer NOT NULL CHECK (offset_bytes >= 0 AND offset_bytes % 4128768 = 0),
    body bytea NOT NULL CHECK (octet_length(body) BETWEEN 1 AND 4128768),
    PRIMARY KEY (organization, actor, id, offset_bytes),
    FOREIGN KEY (organization, actor, id) REFERENCES office_import (organization, actor, id) ON DELETE CASCADE
);

CREATE TABLE office_export (
    organization text NOT NULL,
    actor uuid NOT NULL,
    id uuid NOT NULL,
    resource uuid NOT NULL,
    body bytea NOT NULL CHECK (octet_length(body) BETWEEN 1 AND 8388608),
    expires_at timestamptz NOT NULL DEFAULT now() + interval '1 hour',
    PRIMARY KEY (organization, actor, id)
);

CREATE INDEX office_export_expiration ON office_export (expires_at);

DO $$
DECLARE
    -- The runtime role: <database>_r when the deployment controller provisioned the database (PRD 0031),
    -- otherwise <database>_runtime for a database the operator provisioned with provision-db.sh.
    runtime name := coalesce((SELECT rolname FROM pg_roles WHERE rolname = current_database() || '_r'),
                             current_database() || '_runtime');
BEGIN
    EXECUTE format('REVOKE ALL ON office_create, office_import, office_import_chunk, office_export FROM PUBLIC, %1$I', runtime);
    EXECUTE format('GRANT SELECT, INSERT ON office_create TO %1$I', runtime);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE (received, resource), DELETE ON office_import TO %1$I', runtime);
    EXECUTE format('GRANT SELECT, INSERT, DELETE ON office_import_chunk TO %1$I', runtime);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE (expires_at), DELETE ON office_export TO %1$I', runtime);
END $$;
