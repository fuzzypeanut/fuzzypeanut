-- An authenticated backend observation may advance a submission to running.
-- This function never grants workload permissions or activates a candidate.
CREATE FUNCTION registry_record_runtime_running(
    org text, operation text, fence text, adapter text,
    signer text, kid text, verified_key text, expires_at bigint
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    -- This takes the same authoritative locks and performs the exact active
    -- proof/key/fence checks. The locks are held until this operation commits.
    IF NOT public.registry_record_submission(
        org,operation,fence,adapter,signer,kid,verified_key,expires_at
    ) THEN
        RETURN false;
    END IF;

    UPDATE public.registry_execution_observation
        SET state='running',recorded_at=clock_timestamp()
        WHERE organization=org AND request_id=operation AND target=adapter AND state='submitted';
    IF FOUND THEN
        INSERT INTO public.registry_journal (operator,action,subject)
            VALUES (signer,'observe-runtime-running',org || '/' || operation || '/' || adapter);
    END IF;
    RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION registry_record_runtime_running(text,text,text,text,text,text,text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION registry_record_runtime_running(text,text,text,text,text,text,text,bigint) TO fp_registry_runtime;
