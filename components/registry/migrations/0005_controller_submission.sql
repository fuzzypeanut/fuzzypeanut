ALTER TABLE registry_execution_observation
    DROP CONSTRAINT registry_execution_observation_state_check,
    ADD CHECK (state IN ('submitted','running','quarantined','cleaned'));

-- The HTTP registry runtime can submit one bounded observation. It cannot
-- update existing observations or mutate approvals, trust, or active entries.
CREATE FUNCTION registry_record_submission(
    org text, operation text, fence text, adapter text,
    signer text, kid text, verified_key text, expires_at bigint
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    current_trust bigint;
    current_org bigint;
    current_intent boolean;
    inserted bigint;
BEGIN
    IF adapter NOT IN ('compose','kubernetes') OR pg_catalog.pg_is_in_recovery() THEN
        RETURN false;
    END IF;

    -- Lock in the same authority -> organization order as catalog mutations.
    SELECT generation INTO current_trust
        FROM public.registry_authority WHERE singleton FOR SHARE;
    SELECT generation INTO current_org
        FROM public.registry_organization WHERE organization=org FOR SHARE;
    PERFORM 1 FROM public.registry_controller_key
        WHERE issuer=signer AND organization=org AND key_id=kid
          AND public_key=verified_key AND NOT withdrawn FOR SHARE;
    IF NOT FOUND OR extract(epoch FROM clock_timestamp()) >= expires_at THEN
        RETURN false;
    END IF;

    SELECT EXISTS (
        SELECT 1 FROM public.registry_execution_fence f
        JOIN public.registry_intent i USING (organization,request_id)
        WHERE f.organization=org AND f.request_id=operation AND f.nonce::text=fence
          AND i.organization_generation=current_org AND i.trust_generation=current_trust
    ) INTO current_intent;
    IF NOT current_intent THEN
        RETURN false;
    END IF;

    INSERT INTO public.registry_execution_observation (organization,request_id,target,state)
        VALUES (org,operation,adapter,'submitted')
        ON CONFLICT (organization,request_id,target) DO NOTHING;
    GET DIAGNOSTICS inserted = ROW_COUNT;
    IF inserted = 1 THEN
        INSERT INTO public.registry_journal (operator,action,subject)
            VALUES (signer,'submit-execution',org || '/' || operation || '/' || adapter);
        RETURN true;
    END IF;

    RETURN EXISTS (
        SELECT 1 FROM public.registry_execution_observation
        WHERE organization=org AND request_id=operation AND target=adapter
          AND state IN ('submitted','running')
    );
END;
$$;
REVOKE ALL ON FUNCTION registry_record_submission(text,text,text,text,text,text,text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION registry_record_submission(text,text,text,text,text,text,text,bigint) TO fp_registry_runtime;
