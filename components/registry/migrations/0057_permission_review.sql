-- PRD 0102. As in 0043; each requested permission in a review also has its short name, the earlier permissions that it
-- takes the place of, and the routes that it opens.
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
                'permissions',coalesce((SELECT jsonb_agg(request::jsonb||jsonb_build_object(
                    'description',definition->'description','name',definition->'name',
                    'replaces',coalesce(definition->'replaces','[]'::jsonb),
                    'routes',coalesce((SELECT jsonb_agg(route->'id' ORDER BY route->>'id')
                        FROM jsonb_array_elements(p.manifest#>'{registrations,routes}') route
                        WHERE route->>'permission'=request->>'id'),'[]'::jsonb)) ORDER BY request->>'id')
                    FROM jsonb_array_elements(p.manifest->'permissions'->'requests') request
                    LEFT JOIN LATERAL (SELECT declared AS definition
                        FROM jsonb_array_elements(p.manifest->'permissions'->'definitions') declared
                        WHERE declared->>'id'=request->>'id' LIMIT 1) one ON true),'[]'::jsonb),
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