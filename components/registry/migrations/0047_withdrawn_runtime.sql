-- The controller withdraws its running report before it removes the workload of a fence that is still current. The
-- withdrawal takes the organization lock that activation takes, so the Registry decides which came first: after a
-- withdrawal registry_activate_runtime finds no running observation and refuses; after an activation the controller
-- learns that the installation is active. Observations stored before this migration stay valid as they are.

-- Unix time until which the proof of the last withdrawal was valid. A running report whose proof expires no later was
-- signed before the withdrawal and only arrived after it.
ALTER TABLE registry_execution_observation ADD COLUMN withdrawn_until bigint;

CREATE FUNCTION registry_withdraw_runtime(
    org text, operation text, fence text, adapter text,
    signer text, kid text, verified_key text, expires_at bigint
) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    current_trust bigint;
    current_org bigint;
    previous_state text;
BEGIN
    IF adapter NOT IN ('compose','kubernetes') OR pg_catalog.pg_is_in_recovery() THEN
        RETURN NULL;
    END IF;
    -- The order in which activation and cleanup lock.
    SELECT generation INTO current_trust
        FROM public.registry_authority WHERE singleton FOR SHARE;
    SELECT generation INTO current_org
        FROM public.registry_organization WHERE organization=org FOR UPDATE;
    PERFORM 1 FROM public.registry_controller_key
        WHERE issuer=signer AND organization=org AND key_id=kid
          AND public_key=verified_key AND NOT withdrawn FOR SHARE;
    IF NOT FOUND OR extract(epoch FROM clock_timestamp()) >= expires_at THEN
        RETURN NULL;
    END IF;
    PERFORM 1 FROM public.registry_execution_fence f
        JOIN public.registry_intent i USING (organization,request_id)
        WHERE f.organization=org AND f.request_id=operation AND f.nonce::text=fence
          AND i.organization_generation=current_org AND i.trust_generation=current_trust;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;

    SELECT state INTO previous_state FROM public.registry_execution_observation
        WHERE organization=org AND request_id=operation AND target=adapter;
    IF previous_state IN ('quarantined','cleaned') THEN
        RETURN NULL;
    END IF;
    IF EXISTS (
        SELECT 1 FROM public.registry_runtime_activation
        WHERE organization=org AND request_id=operation AND target=adapter
    ) THEN
        RETURN 'activated';
    END IF;

    INSERT INTO public.registry_execution_observation (organization,request_id,target,state,withdrawn_until)
        VALUES (org,operation,adapter,'submitted',expires_at)
        ON CONFLICT (organization,request_id,target)
        DO UPDATE SET state=excluded.state,withdrawn_until=excluded.withdrawn_until,recorded_at=clock_timestamp();
    IF previous_state='running' THEN
        INSERT INTO public.registry_journal (operator,action,subject)
            VALUES (signer,'withdraw-runtime-running',org || '/' || operation || '/' || adapter);
    END IF;
    RETURN 'submitted';
END;
$$;
REVOKE ALL ON FUNCTION registry_withdraw_runtime(text,text,text,text,text,text,text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION registry_withdraw_runtime(text,text,text,text,text,text,text,bigint) TO fp_registry_runtime;

-- As in 0007; a report signed before the last withdrawal changes nothing.
CREATE OR REPLACE FUNCTION registry_record_runtime_running(
    org text, operation text, fence text, adapter text,
    signer text, kid text, verified_key text, expires_at bigint
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF NOT public.registry_record_submission(
        org,operation,fence,adapter,signer,kid,verified_key,expires_at
    ) THEN
        RETURN false;
    END IF;

    UPDATE public.registry_execution_observation
        SET state='running',recorded_at=clock_timestamp()
        WHERE organization=org AND request_id=operation AND target=adapter AND state='submitted'
          AND (withdrawn_until IS NULL OR withdrawn_until<expires_at);
    IF FOUND THEN
        INSERT INTO public.registry_journal (operator,action,subject)
            VALUES (signer,'observe-runtime-running',org || '/' || operation || '/' || adapter);
    END IF;
    RETURN true;
END;
$$;

-- The active installations of the adapter whose fence is current, with their services. The controller starts a
-- workload again that is missing. The install queue (0029) lists every other one.
CREATE FUNCTION registry_native_active_installs(org text, runtime_target text, signing_issuer text, signing_key text,
    signing_pem text, deadline timestamptz)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT jsonb_build_object('organization',org,'target',runtime_target,'installations',coalesce((
        SELECT jsonb_agg(jsonb_build_object('requestId',i.request_id,'fence',f.nonce,'pluginId',i.plugin,
                'services',(SELECT jsonb_agg(service ORDER BY service)
                    FROM jsonb_object_keys(i.snapshot->'workloads') service))
            ORDER BY i.organization_generation,i.request_id)
        FROM registry_runtime_activation r
        JOIN registry_eligible_activation e USING (organization,plugin)
        JOIN registry_intent i ON i.organization=r.organization AND i.request_id=r.request_id
        JOIN registry_install_receipt q ON q.organization=i.organization AND q.request_id::text=i.request_id
        JOIN registry_execution_fence f ON f.organization=i.organization AND f.request_id=i.request_id
        JOIN registry_organization g ON g.organization=i.organization
        CROSS JOIN registry_authority a
        WHERE r.organization=org AND r.target=runtime_target
          AND i.organization_generation=g.generation AND i.trust_generation=a.generation
          AND EXISTS (SELECT FROM jsonb_object_keys(i.snapshot->'workloads'))
    ),'[]'::jsonb))
    WHERE runtime_target IN ('compose','kubernetes') AND NOT pg_is_in_recovery() AND clock_timestamp()<deadline
      AND EXISTS (
        SELECT FROM registry_controller_key WHERE organization=org AND issuer=signing_issuer AND key_id=signing_key
            AND public_key=signing_pem AND NOT withdrawn AND NOT allow_catalog_admin
            AND NOT allow_activation AND NOT allow_route_lookup)
$$;
REVOKE ALL ON FUNCTION registry_native_active_installs(text,text,text,text,text,timestamptz) FROM PUBLIC,fp_registry_runtime;
GRANT EXECUTE ON FUNCTION registry_native_active_installs(text,text,text,text,text,timestamptz) TO fp_registry_runtime;
