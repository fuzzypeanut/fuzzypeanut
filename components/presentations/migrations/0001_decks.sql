CREATE TABLE deck (
    organization text NOT NULL,
    actor uuid NOT NULL,
    id uuid NOT NULL,
    title text NOT NULL CHECK (length(title) BETWEEN 1 AND 160),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
    slide_count int NOT NULL DEFAULT 1 CHECK (slide_count BETWEEN 1 AND 1000),
    deleted boolean NOT NULL DEFAULT false,
    PRIMARY KEY (organization, actor, id)
);
CREATE INDEX deck_by_recent ON deck (organization, actor, updated_at DESC, id DESC) WHERE NOT deleted;
CREATE INDEX deck_by_title ON deck (organization, actor, lower(title), id) WHERE NOT deleted;

-- Only parts changed in a revision are written. A read uses the most recent
-- value at or before the requested revision. SQL NULL is a removed part.
CREATE TABLE deck_part (
    organization text NOT NULL,
    actor uuid NOT NULL,
    deck_id uuid NOT NULL,
    part text NOT NULL CHECK (length(part) BETWEEN 1 AND 120),
    revision bigint NOT NULL CHECK (revision > 0),
    body jsonb,
    PRIMARY KEY (organization, actor, deck_id, part, revision),
    FOREIGN KEY (organization, actor, deck_id) REFERENCES deck (organization, actor, id)
);
CREATE TABLE deck_mutation (
    organization text NOT NULL,
    actor uuid NOT NULL,
    request_id uuid NOT NULL,
    digest bytea NOT NULL,
    deck_id uuid NOT NULL,
    action text NOT NULL,
    revision bigint NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT now(),
    audit_id uuid NOT NULL DEFAULT gen_random_uuid(),
    audit_delivered_at timestamptz,
    PRIMARY KEY (organization, actor, request_id)
);
CREATE INDEX deck_pending_audit ON deck_mutation (organization, occurred_at) WHERE audit_delivered_at IS NULL;
CREATE INDEX deck_history ON deck_mutation (organization, actor, deck_id, revision DESC);
-- The mutation journal is append-only for the runtime role, except for recording Audit delivery.
DO $$
DECLARE
    -- The runtime role: <database>_r when the deployment controller provisioned the database (PRD 0031),
    -- otherwise <database>_runtime for a database the operator provisioned with provision-db.sh.
    runtime name := coalesce((SELECT rolname FROM pg_roles WHERE rolname = current_database() || '_r'),
                             current_database() || '_runtime');
BEGIN
    EXECUTE format('REVOKE UPDATE, DELETE ON deck_mutation FROM %1$I', runtime);
    EXECUTE format('GRANT UPDATE (audit_delivered_at) ON deck_mutation TO %1$I', runtime);
END $$;
