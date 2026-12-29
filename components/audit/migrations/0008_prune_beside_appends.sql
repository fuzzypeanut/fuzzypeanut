-- A prune of months of records takes minutes, and it held the organization's ledger all that time: every event of that
-- organization was refused. The records it deletes lie before the signed checkpoint, so no append reads or changes them,
-- except to recognize a repeated event, which is a record until the commit and a retired event after it. The ledger is
-- therefore locked only for the last checks and the commit.
CREATE OR REPLACE FUNCTION audit_apply_prune(org varchar, first_sequence bigint, last_sequence bigint,
    last_digest bytea, checkpoint_sequence bigint, checkpoint_digest bytea, expected_days integer,
    operation_id uuid, evidence bytea, manual boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
    current_days integer;
    boundary bigint;
BEGIN
    IF org IS NULL OR org !~ '^[A-Za-z0-9._:-]{1,128}$'
        OR first_sequence IS NULL OR last_sequence IS NULL OR checkpoint_sequence IS NULL
        OR operation_id IS NULL OR manual IS NULL THEN
        RAISE EXCEPTION 'Invalid retention operation';
    END IF;
    -- Only one prune at a time. An organization's name has no "/", so this is never another organization's ledger lock.
    PERFORM pg_advisory_xact_lock(hashtextextended('retention/' || org,0));
    IF EXISTS (SELECT 1 FROM public.audit_retention_journal
               WHERE operation=operation_id AND organization=org AND evidence_sha256=evidence
                 AND action IN ('manual-purge','expire')) THEN
        RETURN;
    END IF;
    IF EXISTS (SELECT 1 FROM public.audit_retention_hold WHERE organization=org AND released_at IS NULL) THEN
        RAISE EXCEPTION 'Active retention hold';
    END IF;
    SELECT retention_days INTO current_days FROM public.audit_retention_policy WHERE organization=org;
    IF NOT FOUND THEN current_days := 90; END IF;
    SELECT sequence INTO boundary FROM public.audit_prune_boundary WHERE organization=org;
    IF current_days IS DISTINCT FROM expected_days OR first_sequence <> COALESCE(boundary,0)+1
        OR last_sequence < first_sequence OR checkpoint_sequence <= last_sequence
        OR length(evidence) IS DISTINCT FROM 32
        OR NOT EXISTS (SELECT 1 FROM public.audit_record WHERE organization=org AND sequence=last_sequence AND digest=last_digest)
        OR NOT EXISTS (SELECT 1 FROM public.audit_record WHERE organization=org AND sequence=checkpoint_sequence AND digest=checkpoint_digest)
        OR (SELECT count(*) FROM public.audit_record WHERE organization=org AND sequence BETWEEN first_sequence AND last_sequence)
             <> last_sequence-first_sequence+1
        OR (NOT manual AND (public.audit_expiry_candidate(org) IS NULL OR last_sequence > public.audit_expiry_candidate(org)))
    THEN
        RAISE EXCEPTION 'Retention authorization no longer matches ledger or policy';
    END IF;
    INSERT INTO public.audit_retired_event
        SELECT organization,issuer,event_id,sequence,digest,prior_digest FROM public.audit_record
        WHERE organization=org AND sequence BETWEEN first_sequence AND last_sequence;
    DELETE FROM public.audit_record WHERE organization=org AND sequence BETWEEN first_sequence AND last_sequence;
    -- From here to the commit nobody can append, set a hold or change the policy. What was decided meanwhile counts.
    PERFORM pg_advisory_xact_lock(hashtextextended(org,0));
    IF EXISTS (SELECT 1 FROM public.audit_retention_hold WHERE organization=org AND released_at IS NULL) THEN
        RAISE EXCEPTION 'Active retention hold';
    END IF;
    IF public.audit_retention_days(org) IS DISTINCT FROM expected_days THEN
        RAISE EXCEPTION 'Retention authorization no longer matches ledger or policy';
    END IF;
    INSERT INTO public.audit_prune_boundary VALUES (org,last_sequence,last_digest,operation_id)
        ON CONFLICT (organization) DO UPDATE SET sequence=excluded.sequence,digest=excluded.digest,operation=excluded.operation;
    PERFORM public.audit_record_retention_operation(org,CASE WHEN manual THEN 'manual-purge' ELSE 'expire' END,operation_id,evidence);
END
$$;
