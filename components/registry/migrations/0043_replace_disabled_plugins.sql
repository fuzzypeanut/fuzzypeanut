-- PRD 0095 R-20: a platform update also covers a disabled plugin. It stays disabled, and enabling it afterwards starts
-- the release that the update brought, because the earlier one may name an SDK, a dependency or a publisher key that
-- the updated platform no longer accepts. Open pull requests hold 0040 to 0042.

-- The disabled plugins of org with their last activation. A plugin that was uninstalled since is not among them.
CREATE FUNCTION registry_disabled_plugins(org text)
RETURNS TABLE(plugin text, candidate text, architecture text, request_id text)
LANGUAGE sql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT last.plugin,last.candidate,last.architecture,last.request_id FROM (
        SELECT DISTINCT ON (h.plugin) h.plugin,h.candidate,h.architecture,h.request_id,i.organization_generation
        FROM registry_activation_history h JOIN registry_intent i USING (organization,request_id)
        WHERE h.organization=org ORDER BY h.plugin,i.organization_generation DESC,i.trust_generation DESC
    ) last
    WHERE NOT EXISTS (SELECT FROM registry_approval v WHERE v.organization=org AND v.plugin=last.plugin)
        AND NOT EXISTS (SELECT FROM registry_uninstall u WHERE u.organization=org AND u.plugin=last.plugin
            AND (u.completed_at IS NULL OR u.generation>=last.organization_generation))
        AND NOT EXISTS (SELECT FROM registry_purge u WHERE u.organization=org AND u.plugin=last.plugin
            AND u.confirmed_at IS NOT NULL AND u.completed_at IS NULL)
$$;
REVOKE ALL ON FUNCTION registry_disabled_plugins(text) FROM PUBLIC,fp_registry_runtime;

-- What enabling a disabled plugin starts instead of its last activation, request_id. A later activation makes the row
-- meaningless. inputs are those the enablement is approved with; NULL if the release needs none.
CREATE TABLE registry_disabled_replacement (
    organization text NOT NULL,
    plugin text NOT NULL,
    request_id text NOT NULL,
    candidate text NOT NULL,
    architecture text NOT NULL,
    inputs jsonb,
    PRIMARY KEY (organization,plugin),
    FOREIGN KEY (organization,request_id) REFERENCES registry_intent,
    FOREIGN KEY (candidate,architecture) REFERENCES registry_candidate
);
REVOKE ALL ON registry_disabled_replacement FROM PUBLIC,fp_registry_runtime;

-- As in 0036; a disabled plugin is enabled at its replacement if an update brought one.
CREATE OR REPLACE FUNCTION registry_native_release_candidates(org text, operation text)
RETURNS SETOF registry_candidate LANGUAGE sql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT p.* FROM registry_candidate p
    WHERE CASE operation
        WHEN 'install' THEN EXISTS (
            SELECT FROM registry_admission d WHERE d.organization=org AND d.candidate=p.digest AND d.architecture=p.architecture)
            AND NOT registry_plugin_held(org,p.plugin)
        WHEN 'upgrade' THEN EXISTS (
            SELECT FROM registry_admission d WHERE d.organization=org AND d.candidate=p.digest AND d.architecture=p.architecture)
            AND EXISTS (SELECT FROM registry_eligible_activation a WHERE a.organization=org AND a.plugin=p.plugin
                AND a.architecture=p.architecture AND a.candidate<>p.digest)
        WHEN 'rollback' THEN EXISTS (
            SELECT FROM registry_activation_history h WHERE h.organization=org AND h.plugin=p.plugin
                AND h.candidate=p.digest AND h.architecture=p.architecture)
            AND EXISTS (SELECT FROM registry_eligible_activation a WHERE a.organization=org AND a.plugin=p.plugin
                AND a.architecture=p.architecture AND a.candidate<>p.digest)
        WHEN 'enable' THEN (p.plugin,p.digest,p.architecture) IN (
            SELECT d.plugin,coalesce(r.candidate,d.candidate),coalesce(r.architecture,d.architecture)
            FROM registry_disabled_plugins(org) d LEFT JOIN registry_disabled_replacement r
                ON r.organization=org AND r.plugin=d.plugin AND r.request_id=d.request_id)
        ELSE false
    END
    AND NOT EXISTS (SELECT FROM registry_uninstall u WHERE u.organization=org AND u.plugin=p.plugin AND u.completed_at IS NULL)
    AND NOT EXISTS (SELECT FROM registry_purge u WHERE u.organization=org AND u.plugin=p.plugin
        AND u.confirmed_at IS NOT NULL AND u.completed_at IS NULL)
$$;


-- As in 0035, or the inputs of a disabled plugin's replacement.
CREATE OR REPLACE FUNCTION registry_release_inputs(org text, plugin_id text) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT CASE WHEN r.request_id IS NULL THEN i.snapshot->'inputs' ELSE r.inputs END
    FROM registry_activation_history h JOIN registry_intent i USING (organization,request_id)
    LEFT JOIN registry_disabled_replacement r
        ON r.organization=h.organization AND r.plugin=h.plugin AND r.request_id=h.request_id
    WHERE h.organization=org AND h.plugin=plugin_id
    ORDER BY i.organization_generation DESC LIMIT 1
$$;

-- As in 0038. An operator who replaces a provider in an update passes replacing: the provider returns in the same
-- update, so a disabled consumer that requires it does not hold it. The Shell cannot pass it.
DROP FUNCTION registry_uninstall_retained(text,text,text,text,bigint,text,uuid,timestamptz);
CREATE FUNCTION registry_uninstall_retained(org text, plugin_id text, request text, runtime_target text,
    expected bigint, actor text, browser uuid, deadline timestamptz, replacing boolean DEFAULT false)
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
        IF NOT replacing AND EXISTS (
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
REVOKE ALL ON FUNCTION registry_uninstall_retained(text,text,text,text,bigint,text,uuid,timestamptz,boolean) FROM PUBLIC,fp_registry_runtime;
