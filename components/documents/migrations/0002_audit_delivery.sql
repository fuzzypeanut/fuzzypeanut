ALTER TABLE document_mutation
    ADD COLUMN audit_id uuid NOT NULL DEFAULT gen_random_uuid(),
    ADD COLUMN audit_delivered_at timestamptz;

CREATE INDEX document_pending_audit
    ON document_mutation (organization, occurred_at, audit_id)
    WHERE audit_delivered_at IS NULL;
GRANT UPDATE (audit_delivered_at) ON document_mutation TO fp_documents_runtime;
