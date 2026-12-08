CREATE TABLE audit_prune_boundary (
    organization varchar(128) PRIMARY KEY,
    sequence bigint NOT NULL CHECK (sequence > 0),
    digest bytea NOT NULL CHECK (octet_length(digest) = 32),
    operation uuid NOT NULL
);

-- Keep only a deduplication fingerprint when the corresponding event expires.
CREATE TABLE audit_retired_event (
    organization varchar(128) NOT NULL,
    issuer varchar(128) NOT NULL,
    event_id uuid NOT NULL,
    sequence bigint NOT NULL,
    digest bytea NOT NULL CHECK (octet_length(digest) = 32),
    prior_digest bytea NOT NULL CHECK (octet_length(prior_digest) = 32),
    PRIMARY KEY (organization,issuer,event_id)
);

ALTER TABLE audit_retention_journal ADD COLUMN operation uuid UNIQUE;
ALTER TABLE audit_retention_journal ADD COLUMN evidence_sha256 bytea;
CREATE FUNCTION audit_retention_days(org varchar) RETURNS integer LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
    SELECT CASE WHEN EXISTS (SELECT 1 FROM public.audit_retention_policy WHERE organization=org)
      THEN (SELECT retention_days FROM public.audit_retention_policy WHERE organization=org) ELSE 90 END
$$;
REVOKE ALL ON FUNCTION audit_retention_days(varchar) FROM PUBLIC;
REVOKE ALL ON audit_prune_boundary,audit_retired_event FROM PUBLIC,fp_audit_runtime;
GRANT SELECT ON audit_retired_event TO fp_audit_runtime;

CREATE FUNCTION audit_record_retention_operation(org varchar, action_name text, operation_id uuid, evidence bytea)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
    INSERT INTO public.audit_retention_journal (organization, actor, action, operation, evidence_sha256)
    VALUES (org,session_user,action_name,operation_id,evidence)
$$;

-- Execute only with a dedicated verifier credential after verifying and syncing the external evidence.
CREATE FUNCTION audit_apply_prune(org varchar, first_sequence bigint, last_sequence bigint,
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
    PERFORM pg_advisory_xact_lock(hashtextextended(org,0));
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
    INSERT INTO public.audit_prune_boundary VALUES (org,last_sequence,last_digest,operation_id)
        ON CONFLICT (organization) DO UPDATE SET sequence=excluded.sequence,digest=excluded.digest,operation=excluded.operation;
    PERFORM public.audit_record_retention_operation(org,CASE WHEN manual THEN 'manual-purge' ELSE 'expire' END,operation_id,evidence);
    DELETE FROM public.audit_record WHERE organization=org AND sequence BETWEEN first_sequence AND last_sequence;
END
$$;
REVOKE ALL ON FUNCTION audit_apply_prune(varchar,bigint,bigint,bytea,bigint,bytea,integer,uuid,bytea,boolean),
    audit_record_retention_operation(varchar,text,uuid,bytea) FROM PUBLIC;

CREATE FUNCTION audit_apply_expiration(varchar,bigint,bigint,bytea,bigint,bytea,integer,uuid,bytea)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
    SELECT public.audit_apply_prune($1,$2,$3,$4,$5,$6,$7,$8,$9,false)
$$;
CREATE FUNCTION audit_apply_manual_purge(varchar,bigint,bigint,bytea,bigint,bytea,integer,uuid,bytea)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
    SELECT public.audit_apply_prune($1,$2,$3,$4,$5,$6,$7,$8,$9,true)
$$;
CREATE FUNCTION audit_log_archive(org varchar, operation_id uuid, evidence bytea)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(org,0));
    IF EXISTS (SELECT 1 FROM public.audit_retention_journal WHERE organization=org AND operation=operation_id
        AND action='archive' AND evidence_sha256=evidence) THEN
        RETURN;
    END IF;
    PERFORM public.audit_record_retention_operation(org,'archive',operation_id,evidence);
END
$$;
REVOKE ALL ON FUNCTION audit_apply_expiration(varchar,bigint,bigint,bytea,bigint,bytea,integer,uuid,bytea),
    audit_apply_manual_purge(varchar,bigint,bigint,bytea,bigint,bytea,integer,uuid,bytea),
    audit_log_archive(varchar,uuid,bytea) FROM PUBLIC;
