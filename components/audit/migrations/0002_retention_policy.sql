-- Use database receipt time. Producers must not be able to backdate eligibility.
ALTER TABLE audit_record ADD COLUMN received_at timestamptz NOT NULL DEFAULT clock_timestamp();
REVOKE INSERT ON audit_record FROM fp_audit_runtime;
GRANT INSERT (organization,sequence,issuer,event_id,payload,prior_digest,digest)
    ON audit_record TO fp_audit_runtime;

CREATE TABLE audit_retention_policy (
    organization varchar(128) PRIMARY KEY,
    retention_days integer CHECK (retention_days BETWEEN 1 AND 36500)
);
CREATE TABLE audit_retention_hold (
    organization varchar(128) NOT NULL,
    hold_id uuid NOT NULL,
    established_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    released_at timestamptz,
    PRIMARY KEY (organization,hold_id)
);
CREATE TABLE audit_retention_journal (
    organization varchar(128) NOT NULL,
    actor name NOT NULL,
    action text NOT NULL,
    hold_id uuid,
    retention_days integer,
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
REVOKE ALL ON audit_retention_policy,audit_retention_hold,audit_retention_journal
    FROM PUBLIC,fp_audit_runtime;

CREATE FUNCTION audit_set_retention(org varchar, days integer) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
    IF org IS NULL OR org !~ '^[A-Za-z0-9._:-]{1,128}$' THEN
        RAISE EXCEPTION 'Invalid organization';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(org,0));
    INSERT INTO public.audit_retention_policy VALUES (org,days)
        ON CONFLICT (organization) DO UPDATE SET retention_days=excluded.retention_days;
    INSERT INTO public.audit_retention_journal (organization,actor,action,retention_days)
        VALUES (org,session_user,'set-retention',days);
END;
$$;

CREATE FUNCTION audit_establish_hold(org varchar, id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
    IF org IS NULL OR org !~ '^[A-Za-z0-9._:-]{1,128}$' THEN
        RAISE EXCEPTION 'Invalid organization';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(org,0));
    INSERT INTO public.audit_retention_hold (organization,hold_id) VALUES (org,id);
    INSERT INTO public.audit_retention_journal (organization,actor,action,hold_id)
        VALUES (org,session_user,'establish-hold',id);
END;
$$;

CREATE FUNCTION audit_release_hold(org varchar, id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(org,0));
    UPDATE public.audit_retention_hold SET released_at=clock_timestamp()
        WHERE organization=org AND hold_id=id AND released_at IS NULL;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Active hold unavailable';
    END IF;
    INSERT INTO public.audit_retention_journal (organization,actor,action,hold_id)
        VALUES (org,session_user,'release-hold',id);
END;
$$;

-- A policy may expire only a contiguous prefix. Keep the current head.
-- This view is a read-only planning input, never authorization to delete.
CREATE FUNCTION audit_expiry_candidate(org varchar) RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
    WITH policy AS (
        SELECT COALESCE((SELECT retention_days FROM public.audit_retention_policy
                         WHERE organization=org),90) days
        WHERE NOT EXISTS (SELECT 1 FROM public.audit_retention_policy
                          WHERE organization=org AND retention_days IS NULL)
          AND NOT EXISTS (SELECT 1 FROM public.audit_retention_hold
                          WHERE organization=org AND released_at IS NULL)
    ), limits AS (
        SELECT max(sequence) head,
            min(sequence) FILTER (WHERE received_at >= statement_timestamp() - make_interval(days=>policy.days)) first_retained
        FROM public.audit_record CROSS JOIN policy WHERE organization=org
    )
    SELECT CASE WHEN head IS NOT NULL THEN NULLIF(LEAST(head-1,COALESCE(first_retained-1,head-1)),0) END
    FROM limits
$$;

REVOKE ALL ON FUNCTION audit_set_retention(varchar,integer),
    audit_establish_hold(varchar,uuid), audit_release_hold(varchar,uuid),
    audit_expiry_candidate(varchar) FROM PUBLIC;
