-- PRD 0043. Retain the locks, authorization and replay behavior of 0017 on both uninstall paths.
CREATE OR REPLACE FUNCTION registry_uninstall_retained(org text, plugin_id text, request text, runtime_target text,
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
        -- A disabled plugin can still be re-enabled. Follow its last activation as well as the
        -- latest intent (an upgrade may not have activated yet), never a superseded installation.
        IF EXISTS (
            WITH held AS (
                SELECT i.candidate,i.architecture,
                    row_number() OVER (PARTITION BY i.plugin ORDER BY i.organization_generation DESC,
                        i.trust_generation DESC) AS latest,
                    row_number() OVER (PARTITION BY i.plugin ORDER BY (h.request_id IS NOT NULL) DESC,
                        i.organization_generation DESC,i.trust_generation DESC) AS last_activated
                FROM registry_intent i LEFT JOIN registry_activation_history h USING (organization,request_id)
                WHERE i.organization=org AND i.plugin<>plugin_id
                    AND NOT EXISTS (SELECT FROM registry_uninstall u WHERE u.organization=org AND u.plugin=i.plugin
                        AND u.completed_at IS NOT NULL AND u.generation>=i.organization_generation)
            )
            SELECT FROM held JOIN registry_candidate c ON c.digest=held.candidate AND c.architecture=held.architecture
            WHERE (held.latest=1 OR held.last_activated=1)
                AND c.manifest->'dependencies' @> jsonb_build_array(jsonb_build_object('id',plugin_id,'optional',false))
        ) THEN RETURN 'DEPENDENCY_IN_USE'; END IF;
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
