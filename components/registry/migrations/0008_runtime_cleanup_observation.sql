-- Cleanup is allowed for a known stale or terminal operation. It cannot
-- acknowledge arbitrary failure as final or advance an operation to active.
CREATE FUNCTION registry_record_runtime_cleaned(
    org text, operation text, fence text, adapter text,
    signer text, kid text, verified_key text, expires_at bigint
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    current_trust bigint;
    current_org bigint;
    expected_org bigint;
    expected_trust bigint;
    previous_state text;
BEGIN
    IF adapter NOT IN ('compose','kubernetes') OR pg_catalog.pg_is_in_recovery() THEN
        RETURN false;
    END IF;
    SELECT generation INTO current_trust
        FROM public.registry_authority WHERE singleton FOR SHARE;
    SELECT generation INTO current_org
        FROM public.registry_organization WHERE organization=org FOR UPDATE;
    PERFORM 1 FROM public.registry_controller_key
        WHERE issuer=signer AND organization=org AND key_id=kid
          AND public_key=verified_key AND NOT withdrawn FOR SHARE;
    IF NOT FOUND OR extract(epoch FROM clock_timestamp()) >= expires_at THEN
        RETURN false;
    END IF;
    SELECT i.organization_generation,i.trust_generation INTO expected_org,expected_trust
        FROM public.registry_execution_fence f
        JOIN public.registry_intent i USING (organization,request_id)
        WHERE f.organization=org AND f.request_id=operation AND f.nonce::text=fence;
    IF NOT FOUND THEN
        RETURN false;
    END IF;

    SELECT state INTO previous_state FROM public.registry_execution_observation
        WHERE organization=org AND request_id=operation AND target=adapter;
    IF previous_state = 'cleaned' THEN
        RETURN true;
    END IF;
    IF current_org = expected_org AND current_trust = expected_trust
        AND previous_state IS DISTINCT FROM 'quarantined' THEN
        RETURN false;
    END IF;

    INSERT INTO public.registry_execution_observation (organization,request_id,target,state)
        VALUES (org,operation,adapter,'cleaned')
        ON CONFLICT (organization,request_id,target)
        DO UPDATE SET state=excluded.state,recorded_at=clock_timestamp();
    INSERT INTO public.registry_journal (operator,action,subject)
        VALUES (signer,'observe-runtime-cleaned',org || '/' || operation || '/' || adapter);
    RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION registry_record_runtime_cleaned(text,text,text,text,text,text,text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION registry_record_runtime_cleaned(text,text,text,text,text,text,text,bigint) TO fp_registry_runtime;
