ALTER TABLE document_mutation
    ADD COLUMN audit_id uuid NOT NULL DEFAULT gen_random_uuid(),
    ADD COLUMN audit_delivered_at timestamptz;

CREATE INDEX document_pending_audit
    ON document_mutation (organization, occurred_at, audit_id)
    WHERE audit_delivered_at IS NULL;
DO $$
DECLARE
    -- The runtime role: <database>_r when the deployment controller provisioned the database (PRD 0031),
    -- otherwise <database>_runtime for a database the operator provisioned with provision-db.sh.
    runtime name := coalesce((SELECT rolname FROM pg_roles WHERE rolname = current_database() || '_r'),
                             current_database() || '_runtime');
BEGIN
    EXECUTE format('GRANT UPDATE (audit_delivered_at) ON document_mutation TO %1$I', runtime);
END $$;
