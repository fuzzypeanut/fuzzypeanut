-- PRD 0061: a one-time proof is worth nothing after it expired, but nothing deleted its row. The service now deletes
-- expired rows itself, through a function that can delete nothing else.

-- The service's own limits (1.5 s for a lock, 2.5 s for a statement) are too short for a table that grew for months.
SET LOCAL lock_timeout = '15s';
SET LOCAL statement_timeout = '5min';

-- Lock first: a proof that is accepted while this runs must not be lost. TRUNCATE gives the space back at once.
LOCK TABLE consumed_proof IN ACCESS EXCLUSIVE MODE;
CREATE TEMPORARY TABLE kept_proof ON COMMIT DROP AS
    SELECT workload,jti,expires_at FROM public.consumed_proof WHERE expires_at >= now() - interval '1 minute';
TRUNCATE public.consumed_proof;
INSERT INTO public.consumed_proof (workload,jti,expires_at) SELECT workload,jti,expires_at FROM kept_proof;

-- Deletes at most 5000 proofs that expired more than a minute ago and says how many. One replica at a time: another
-- one deletes nothing meanwhile. The caller chooses neither the time nor the margin.
CREATE FUNCTION delete_expired_proofs() RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    -- In a variable, so that the index on expires_at can be used.
    cutoff timestamptz := clock_timestamp() - interval '1 minute';
    removed integer;
BEGIN
    IF NOT pg_try_advisory_xact_lock(hashtextextended('fp_identity.delete_expired_proofs',0)) THEN RETURN 0; END IF;
    DELETE FROM consumed_proof WHERE ctid = ANY(ARRAY(
        SELECT ctid FROM consumed_proof WHERE expires_at < cutoff ORDER BY expires_at LIMIT 5000));
    GET DIAGNOSTICS removed = ROW_COUNT;
    RETURN removed;
END;
$$;
REVOKE ALL ON FUNCTION delete_expired_proofs() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION delete_expired_proofs() TO fp_identity_runtime;
