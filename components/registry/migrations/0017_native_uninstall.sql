ALTER TABLE registry_uninstall ADD COLUMN browser_actor uuid;

CREATE FUNCTION registry_uninstall_retained(org text, plugin_id text, request text, runtime_target text,
    expected bigint, actor text, browser uuid, deadline timestamptz)
RETURNS text LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    current_generation bigint;
    prior registry_uninstall%ROWTYPE;
    journal_subject text := org||'/'||plugin_id||'/'||request;
BEGIN
    PERFORM 1 FROM registry_authority WHERE singleton FOR UPDATE;
    SELECT generation INTO current_generation FROM registry_organization WHERE organization=org FOR UPDATE;
    IF deadline IS NOT NULL AND deadline<=clock_timestamp() THEN RETURN 'ACCESS_DENIED'; END IF;
    SELECT * INTO prior FROM registry_uninstall WHERE organization=org AND request_id=request;
    IF FOUND THEN
        IF (prior.plugin,prior.target,prior.generation) IS DISTINCT FROM (plugin_id,runtime_target,expected)
            OR (browser IS NOT NULL AND prior.browser_actor IS DISTINCT FROM browser) THEN
            RETURN 'IDEMPOTENCY_CONFLICT';
        END IF;
        IF prior.completed_at IS NOT NULL THEN RETURN 'uninstalled'; END IF;
    ELSE
        IF coalesce(current_generation,0) IS DISTINCT FROM expected THEN RETURN 'STALE_GENERATION'; END IF;
        IF EXISTS (SELECT FROM registry_uninstall WHERE organization=org AND plugin=plugin_id AND completed_at IS NULL)
            THEN RETURN 'OPERATION_CONFLICT'; END IF;
        IF NOT EXISTS (SELECT FROM registry_intent WHERE organization=org AND plugin=plugin_id)
            THEN RETURN 'OPERATION_UNKNOWN'; END IF;
        IF EXISTS (SELECT FROM registry_approval WHERE organization=org AND plugin=plugin_id)
            THEN RETURN 'DISABLE_REQUIRED'; END IF;
        INSERT INTO registry_uninstall(organization,request_id,plugin,target,generation,browser_actor)
            VALUES(org,request,plugin_id,runtime_target,expected,browser);
        INSERT INTO registry_journal(operator,action,subject) VALUES(actor,'uninstall-requested',journal_subject);
    END IF;
    -- Every prepared intent could have created a workload before reporting it.
    IF EXISTS (
        SELECT FROM registry_execution_fence f JOIN registry_intent i USING (organization,request_id)
        WHERE i.organization=org AND i.plugin=plugin_id AND (
            NOT EXISTS (SELECT FROM registry_execution_observation e
                WHERE e.organization=f.organization AND e.request_id=f.request_id AND e.target=runtime_target AND e.state='cleaned')
            OR EXISTS (SELECT FROM registry_execution_observation e
                WHERE e.organization=f.organization AND e.request_id=f.request_id AND e.state<>'cleaned')))
        THEN RETURN 'cleanupPending';
    END IF;
    UPDATE registry_uninstall SET completed_at=clock_timestamp() WHERE organization=org AND request_id=request;
    INSERT INTO registry_journal(operator,action,subject) VALUES(actor,'uninstall-retained',journal_subject);
    RETURN 'uninstalled';
END;
$$;
REVOKE ALL ON FUNCTION registry_uninstall_retained(text,text,text,text,bigint,text,uuid,timestamptz) FROM PUBLIC,fp_registry_runtime;

CREATE FUNCTION registry_browser_uninstall(org text, actor uuid, runtime_target text,
    signing_issuer text, signing_key text, signing_pem text, deadline timestamptz,
    plugin_id text, request uuid, expected bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    outcome text;
BEGIN
    PERFORM 1 FROM registry_controller_key WHERE organization=org AND issuer=signing_issuer AND key_id=signing_key
        AND public_key=signing_pem AND allow_catalog_admin AND NOT withdrawn FOR SHARE;
    IF NOT FOUND OR pg_is_in_recovery() OR deadline<=clock_timestamp() THEN
        RETURN jsonb_build_object('code','ACCESS_DENIED');
    END IF;
    IF plugin_id IS NOT NULL THEN
        outcome := registry_uninstall_retained(org,plugin_id,request::text,runtime_target,expected,actor::text,actor,deadline);
        IF outcome IN ('cleanupPending','uninstalled') THEN
            RETURN jsonb_build_object('state',outcome,'data','retained');
        END IF;
        RETURN jsonb_build_object('code',outcome);
    END IF;
    RETURN jsonb_build_object('generation',coalesce((SELECT generation FROM registry_organization WHERE organization=org),0),
        'plugins',coalesce((
            SELECT jsonb_agg(jsonb_build_object('pluginId',latest.plugin,
                'state',CASE WHEN u.request_id IS NULL THEN 'disabled'
                    WHEN u.completed_at IS NULL THEN 'cleanupPending' ELSE 'uninstalled' END,
                'request',CASE WHEN u.browser_actor=actor AND u.target=runtime_target AND u.completed_at IS NULL
                    THEN jsonb_build_object('requestId',u.request_id,'generation',u.generation) END)
                ORDER BY latest.plugin)
            FROM (
                SELECT plugin,max(organization_generation) AS generation FROM registry_intent
                WHERE organization=org GROUP BY plugin
            ) latest
            LEFT JOIN LATERAL (
                SELECT * FROM registry_uninstall
                WHERE organization=org AND plugin=latest.plugin AND generation>=latest.generation
                ORDER BY generation DESC,completed_at DESC NULLS FIRST,request_id LIMIT 1
            ) u ON true
            WHERE NOT EXISTS (SELECT FROM registry_approval WHERE organization=org AND plugin=latest.plugin)
        ),'[]'::jsonb));
END;
$$;
REVOKE ALL ON FUNCTION registry_browser_uninstall(text,uuid,text,text,text,text,timestamptz,text,uuid,bigint) FROM PUBLIC,fp_registry_runtime;
GRANT EXECUTE ON FUNCTION registry_browser_uninstall(text,uuid,text,text,text,text,timestamptz,text,uuid,bigint) TO fp_registry_runtime;
