-- Issue #115: a release change in the Administrative Shell keeps the inputs the administrator approved.
-- Disabling a plugin deletes its approval, and with it the egress bindings and secret sources recorded at
-- installation (0029). The Shell's re-enable, upgrade and rollback commands carry no inputs, so the new intent had
-- none, the controller found no binding and refused the workload (WORKLOAD_POLICY). A release change without inputs
-- now reuses those of the plugin's last activated installation; a command that carries inputs still records its own.
-- The Available view also lists the disabled plugins, which can only be re-enabled, so it offers no installation the
-- Registry would refuse.

-- The inputs recorded for the plugin's last activated intent in org, or NULL.
CREATE FUNCTION registry_release_inputs(org text, plugin_id text) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT i.snapshot->'inputs' FROM registry_activation_history h JOIN registry_intent i USING (organization,request_id)
    WHERE h.organization=org AND h.plugin=plugin_id
    ORDER BY i.organization_generation DESC LIMIT 1
$$;
REVOKE ALL ON FUNCTION registry_release_inputs(text,text) FROM PUBLIC,fp_registry_runtime;

-- The inputs a browser command is approved with: its own, or for a release change the reused ones.
CREATE FUNCTION registry_browser_command_inputs(org text, plugin_id text, command_data jsonb) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT coalesce(nullif(command_data->'inputs','null'::jsonb),
        CASE WHEN coalesce(command_data->>'operation','install')<>'install'
            THEN nullif(registry_release_inputs(org,plugin_id),'null'::jsonb) END)
$$;
REVOKE ALL ON FUNCTION registry_browser_command_inputs(text,text,jsonb) FROM PUBLIC,fp_registry_runtime;

-- As in 0027; the state of a command now carries the inputs it is approved with.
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
                'frontend',p.manifest->'frontend' IS NOT NULL AND p.manifest->'frontend'<>'null'::jsonb,
                'audit',EXISTS (SELECT FROM jsonb_array_elements(p.manifest->'services') service
                    WHERE service->'audit'='true'::jsonb))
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

-- As in 0029, but the approval and the plan carry the command's inputs, or for a release change the reused ones.
CREATE OR REPLACE FUNCTION registry_save_browser_install(org text, acting uuid, signing_issuer text, signing_key text,
    signing_pem text, deadline timestamptz, command_data jsonb, plan jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    state jsonb;
    command_id uuid := (command_data->>'requestId')::uuid;
    candidate_key text := command_data->>'candidate';
    selected_arch text := command_data->>'architecture';
    operation text := coalesce(command_data->>'operation','install');
    revision bigint;
    trust_revision bigint;
    plugin_id text;
    approved_inputs jsonb;
BEGIN
    state := registry_browser_install_state(org,acting,signing_issuer,signing_key,signing_pem,deadline,command_data,true);
    IF state ? 'code' OR state ? 'accepted' THEN RETURN state; END IF;
    revision := (state->>'generation')::bigint + 1;
    trust_revision := (state->>'trustGeneration')::bigint;
    plugin_id := state->>'plugin';
    approved_inputs := nullif(state->'inputs','null'::jsonb);
    IF (plan->>'generation')::bigint IS DISTINCT FROM revision
        OR (plan->>'trustGeneration')::bigint IS DISTINCT FROM trust_revision
        OR (plan->'inputs') IS DISTINCT FROM approved_inputs
        THEN RETURN jsonb_build_object('code','STALE_GENERATION'); END IF;
    IF operation IN ('upgrade','rollback') THEN
        INSERT INTO registry_release_transition VALUES(org,plugin_id) ON CONFLICT DO NOTHING;
    END IF;
    INSERT INTO registry_approval(organization,plugin,candidate,architecture,trust_generation,grants,frontend,inputs)
    VALUES(org,plugin_id,candidate_key,selected_arch,trust_revision,command_data->'grants',
        (command_data->>'frontend')::boolean,approved_inputs)
    ON CONFLICT(organization,plugin) DO UPDATE SET candidate=excluded.candidate,architecture=excluded.architecture,
        trust_generation=excluded.trust_generation,grants=excluded.grants,frontend=excluded.frontend,inputs=excluded.inputs;
    UPDATE registry_organization SET generation=revision WHERE organization=org;
    INSERT INTO registry_intent VALUES(org,command_id::text,plugin_id,candidate_key,selected_arch,revision,trust_revision,plan);
    INSERT INTO registry_execution_fence(organization,request_id,nonce) VALUES(org,command_id::text,gen_random_uuid());
    INSERT INTO registry_install_receipt VALUES(org,command_id,acting,command_data);
    INSERT INTO registry_journal(operator,action,subject) VALUES
        (acting::text,CASE WHEN operation='install' THEN 'approve' ELSE 'approve-'||operation END,org||'/'||plugin_id||'/'||candidate_key),
        (acting::text,'intent',command_id::text),
        (acting::text,'prepare-execution',command_id::text);
    RETURN jsonb_build_object('requestId',command_id,'accepted',true);
END;
$$;

-- As in 0030, with the disabled plugins: those the Shell can re-enable (registry_native_release_candidates).
CREATE OR REPLACE FUNCTION registry_source_install_state(org text, signing_issuer text, signing_key text, signing_pem text,
    deadline timestamptz) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT jsonb_build_object(
        'generation',coalesce((SELECT generation FROM registry_organization WHERE organization=org),0),
        'trustGeneration',a.generation,'trust',a.trust,
        'installed',coalesce((SELECT jsonb_agg(jsonb_build_object('pluginId',e.plugin,'candidate',e.candidate,
                'architecture',e.architecture,'version',c.manifest->>'version') ORDER BY e.plugin)
            FROM registry_eligible_activation e JOIN registry_candidate c
                ON c.digest=e.candidate AND c.architecture=e.architecture WHERE e.organization=org),'[]'::jsonb),
        'busy',coalesce((SELECT jsonb_agg(DISTINCT plugin) FROM (
            SELECT p.plugin FROM registry_approval p WHERE p.organization=org AND NOT EXISTS (
                SELECT FROM registry_eligible_activation e WHERE e.organization=org AND e.plugin=p.plugin
                    AND e.candidate=p.candidate AND e.architecture=p.architecture)
            UNION SELECT plugin FROM registry_source_install WHERE organization=org AND state='fetching') busy),'[]'::jsonb),
        'disabled',coalesce((SELECT jsonb_agg(DISTINCT p.plugin)
            FROM registry_native_release_candidates(org,'enable') p),'[]'::jsonb),
        'requests',coalesce((SELECT jsonb_agg(registry_source_install_status(r) ORDER BY r.created_at DESC)
            FROM (SELECT * FROM registry_source_install WHERE organization=org ORDER BY created_at DESC LIMIT 50) r),
            '[]'::jsonb))
    FROM registry_authority a
    WHERE a.singleton AND registry_source_install_signer(org,signing_issuer,signing_key,signing_pem,deadline)
$$;

-- As in 0031, for the fences of a Shell release change too. A re-enabled plugin with an administrator-entered secret
-- is provisioned again; its value was delivered at installation and is kept, so its fence has nothing to take. The
-- Registry refused the take, and the controller could not provision the fence.
CREATE OR REPLACE FUNCTION registry_take_pending_inputs(org text, operation text, fence text, runtime_target text,
    signing_issuer text, signing_key text, signing_pem text, deadline timestamptz) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
    IF runtime_target NOT IN ('compose','kubernetes') OR pg_is_in_recovery() OR clock_timestamp()>=deadline THEN
        RETURN NULL;
    END IF;
    PERFORM FROM registry_controller_key WHERE issuer=signing_issuer AND organization=org AND key_id=signing_key
        AND public_key=signing_pem AND NOT withdrawn AND NOT allow_activation AND NOT allow_route_lookup
        AND NOT allow_catalog_admin;
    IF NOT FOUND THEN RETURN NULL; END IF;
    PERFORM FROM registry_execution_fence f JOIN registry_intent i USING (organization,request_id)
        JOIN registry_organization g ON g.organization=i.organization CROSS JOIN registry_authority a
        WHERE f.organization=org AND f.request_id=registry_take_pending_inputs.operation AND f.nonce::text=fence
          AND i.organization_generation=g.generation AND i.trust_generation=a.generation
          AND (EXISTS (SELECT FROM registry_source_install s WHERE s.organization=f.organization
                  AND s.request_id::text=f.request_id AND s.target=runtime_target)
              OR EXISTS (SELECT FROM registry_install_receipt r WHERE r.organization=f.organization
                  AND r.request_id::text=f.request_id AND r.command->>'target'=runtime_target));
    IF NOT FOUND THEN RETURN NULL; END IF;
    RETURN jsonb_build_object('target',runtime_target,'inputs',coalesce((SELECT jsonb_agg(jsonb_build_object(
            'pluginId',s.plugin,'reference',p.reference,'encapsulated',translate(encode(p.encapsulated,'base64'),E'\n',''),
            'ciphertext',translate(encode(p.ciphertext,'base64'),E'\n','')) ORDER BY p.reference)
        FROM registry_pending_input p JOIN registry_source_install s USING (organization,request_id)
        WHERE p.organization=org AND p.request_id::text=registry_take_pending_inputs.operation),'[]'::jsonb));
END;
$$;
