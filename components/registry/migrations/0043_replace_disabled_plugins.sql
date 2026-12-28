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

-- What a disabled plugin's replacement is approved with beyond its earlier release: each input that is new or bound
-- differently, with its binding. An earlier approval without an input record approved none.
CREATE FUNCTION registry_replacement_new_inputs(org text, plugin_id text) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT coalesce(jsonb_agg(jsonb_build_object('kind',field.kind,'name',input.key,'binding',input.value)
        ORDER BY field.kind,input.key),'[]'::jsonb)
    FROM registry_disabled_plugins(org) d
    JOIN registry_disabled_replacement r ON r.organization=org AND r.plugin=d.plugin AND r.request_id=d.request_id
    JOIN registry_intent i ON i.organization=org AND i.request_id=d.request_id
    CROSS JOIN (VALUES ('egress','egress'),('secret','secrets')) field(kind,name)
    CROSS JOIN LATERAL jsonb_each(coalesce(r.inputs->field.name,'{}'::jsonb)) input
    WHERE d.plugin=plugin_id AND i.snapshot->'inputs'->field.name->input.key IS DISTINCT FROM input.value
$$;
REVOKE ALL ON FUNCTION registry_replacement_new_inputs(text,text) FROM PUBLIC,fp_registry_runtime;

-- As in 0041. Enabling a disabled plugin at its replacement shows the new inputs and needs their approval.
CREATE OR REPLACE FUNCTION registry_browser_install_state(org text, acting uuid, signing_issuer text, signing_key text,
    signing_pem text, deadline timestamptz, command_data jsonb, locked boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    a registry_authority%ROWTYPE;
    revision bigint;
    c registry_candidate%ROWTYPE;
    prior registry_install_receipt%ROWTYPE;
    command_id uuid;
    operation text := coalesce(command_data->>'operation','install');
BEGIN
    IF locked THEN
        PERFORM FROM registry_controller_key WHERE organization=org AND issuer=signing_issuer AND key_id=signing_key
            AND public_key=signing_pem AND allow_catalog_admin AND NOT withdrawn FOR SHARE;
        IF NOT FOUND THEN RETURN jsonb_build_object('code','ACCESS_DENIED'); END IF;
        SELECT * INTO a FROM registry_authority WHERE singleton FOR UPDATE;
        INSERT INTO registry_organization VALUES(org,0) ON CONFLICT DO NOTHING;
        SELECT generation INTO revision FROM registry_organization WHERE organization=org FOR UPDATE;
    ELSE
        SELECT * INTO a FROM registry_authority WHERE singleton;
        SELECT generation INTO revision FROM registry_organization WHERE organization=org;
    END IF;
    IF pg_is_in_recovery() OR deadline<=clock_timestamp() OR NOT EXISTS (
        SELECT FROM registry_controller_key WHERE organization=org AND issuer=signing_issuer AND key_id=signing_key
            AND public_key=signing_pem AND allow_catalog_admin AND NOT withdrawn)
        THEN RETURN jsonb_build_object('code','ACCESS_DENIED'); END IF;
    revision := coalesce(revision,0);
    IF command_data IS NULL OR NOT (command_data ? 'requestId') THEN
        RETURN jsonb_build_object('generation',revision,'packages',coalesce((
            SELECT jsonb_agg(jsonb_build_object('candidate',p.digest,'pluginId',p.plugin,'architecture',p.architecture,
                'name',p.manifest->'name','publisher',p.manifest->'publisher','version',p.manifest->'version',
                'activeVersion',(SELECT current_candidate.manifest->'version' FROM registry_eligible_activation e
                    JOIN registry_candidate current_candidate ON current_candidate.digest=e.candidate AND current_candidate.architecture=e.architecture
                    WHERE e.organization=org AND e.plugin=p.plugin),
                'permissions',coalesce((SELECT jsonb_agg(request::jsonb||jsonb_build_object('description',(
                    SELECT definition->'description' FROM jsonb_array_elements(p.manifest->'permissions'->'definitions') definition
                    WHERE definition->>'id'=request->>'id' LIMIT 1)) ORDER BY request->>'id')
                    FROM jsonb_array_elements(p.manifest->'permissions'->'requests') request),'[]'::jsonb),
                'providers',coalesce((
                    SELECT jsonb_agg(provider || jsonb_build_object('version', (
                        SELECT offer->'version' FROM jsonb_array_elements(p.manifest->'capabilities'->'provided') offer
                        WHERE offer->'id'=provider->'capability'
                    )) ORDER BY position)
                    FROM jsonb_array_elements(p.manifest->'providerDeclarations') WITH ORDINALITY AS declarations(provider,position)
                ),'[]'::jsonb),
                'frontend',p.manifest->'frontend' IS NOT NULL AND p.manifest->'frontend'<>'null'::jsonb,
                'audit',EXISTS (SELECT FROM jsonb_array_elements(p.manifest->'services') service
                    WHERE service->'audit'='true'::jsonb),
                'newInputs',CASE WHEN operation='enable' THEN registry_replacement_new_inputs(org,p.plugin) ELSE '[]'::jsonb END)
                ORDER BY p.plugin,p.version_precedence,p.architecture)
            FROM registry_native_release_candidates(org,operation) p
        ),'[]'::jsonb),'installations',coalesce((
            SELECT jsonb_agg(jsonb_build_object('pluginId',i.plugin,'requestId',i.request_id,
                'name',p.manifest->'name','operation',coalesce(r.command->>'operation','install'),
                'state',CASE WHEN e.plugin IS NOT NULL THEN 'active'
                    WHEN i.organization_generation=revision AND i.trust_generation=a.generation AND NOT EXISTS (
                        SELECT FROM registry_execution_observation observation WHERE observation.organization=i.organization
                            AND observation.request_id=i.request_id AND observation.state IN ('quarantined','cleaned')) THEN coalesce((SELECT observation.state FROM registry_execution_observation observation
                        WHERE observation.organization=i.organization AND observation.request_id=i.request_id
                          AND observation.target=coalesce(r.command->>'target', observation.target)
                          AND observation.state IN ('running','submitted')
                        ORDER BY observation.state LIMIT 1),'pending')
                    ELSE 'withdrawn' END) ORDER BY i.plugin,i.organization_generation DESC)
            FROM registry_install_receipt r JOIN registry_intent i
                ON i.organization=r.organization AND i.request_id=r.request_id::text
            JOIN registry_candidate p ON p.digest=i.candidate AND p.architecture=i.architecture
            LEFT JOIN registry_runtime_activation runtime ON runtime.organization=i.organization AND runtime.request_id=i.request_id
            LEFT JOIN registry_eligible_activation e ON e.organization=runtime.organization AND e.plugin=runtime.plugin
            WHERE r.organization=org AND coalesce(r.command->>'operation','install')=operation
        ),'[]'::jsonb));
    END IF;
    command_id := (command_data->>'requestId')::uuid;
    SELECT * INTO prior FROM registry_install_receipt WHERE organization=org AND request_id=command_id;
    IF FOUND THEN
        IF prior.actor<>acting OR prior.command<>command_data THEN
            RETURN jsonb_build_object('code','IDEMPOTENCY_CONFLICT');
        END IF;
        RETURN jsonb_build_object('requestId',command_id,'accepted',true);
    END IF;
    IF revision<>(command_data->>'generation')::bigint THEN RETURN jsonb_build_object('code','STALE_GENERATION'); END IF;
    SELECT p.* INTO c FROM registry_native_release_candidates(org,operation) p
        WHERE p.digest=command_data->>'candidate' AND p.architecture=command_data->>'architecture';
    IF NOT FOUND THEN RETURN jsonb_build_object('code','CANDIDATE_UNKNOWN'); END IF;
    -- What the release declares beyond the earlier approval is approved by name, or nothing is.
    IF operation='enable' AND coalesce((SELECT jsonb_agg(name ORDER BY name)
            FROM (SELECT DISTINCT jsonb_array_elements_text(coalesce(command_data->'approvedInputs','[]'::jsonb)) COLLATE "C" name) given),'[]'::jsonb)
        IS DISTINCT FROM coalesce((SELECT jsonb_agg(name ORDER BY name)
            FROM (SELECT (input->>'kind'||':'||(input->>'name')) COLLATE "C" name
                FROM jsonb_array_elements(registry_replacement_new_inputs(org,c.plugin)) input) declared),'[]'::jsonb)
        THEN RETURN jsonb_build_object('code','INPUTS_UNAPPROVED'); END IF;
    RETURN jsonb_build_object('plugin',c.plugin,'manifest',c.manifest,'workloads',c.workloads,
        'generation',revision,'trustGeneration',a.generation,'trust',a.trust,
        'inputs',registry_browser_command_inputs(org,c.plugin,command_data),
        'priorRelease',(SELECT jsonb_build_array(e.candidate,e.architecture,p.manifest)
            FROM registry_eligible_activation e JOIN registry_candidate p ON p.digest=e.candidate AND p.architecture=e.architecture
            WHERE e.organization=org AND e.plugin=c.plugin),
        'active',coalesce((
            SELECT jsonb_agg(jsonb_build_array(p.digest,p.manifest))
            FROM registry_eligible_activation e JOIN registry_candidate p ON p.digest=e.candidate AND p.architecture=e.architecture
            WHERE e.organization=org AND e.plugin<>c.plugin AND e.architecture=c.architecture
        ),'[]'::jsonb));
END;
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
