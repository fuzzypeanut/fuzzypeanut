CREATE TABLE registry_install_receipt (
    organization text NOT NULL,
    request_id uuid NOT NULL,
    actor uuid NOT NULL,
    command jsonb NOT NULL,
    PRIMARY KEY(organization,request_id)
);
REVOKE ALL ON registry_install_receipt FROM PUBLIC,fp_registry_runtime;

CREATE FUNCTION registry_browser_install_state(org text, acting uuid, signing_issuer text, signing_key text,
    signing_pem text, deadline timestamptz, command_data jsonb, locked boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    a registry_authority%ROWTYPE;
    revision bigint;
    c registry_candidate%ROWTYPE;
    prior registry_install_receipt%ROWTYPE;
    command_id uuid;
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
    IF command_data IS NULL THEN
        RETURN jsonb_build_object('generation',revision,'packages',coalesce((
            SELECT jsonb_agg(jsonb_build_object('candidate',p.digest,'pluginId',p.plugin,'architecture',p.architecture,
                'version',p.manifest->'version','permissions',p.manifest->'permissions'->'requests',
                'frontend',p.manifest->'frontend' IS NOT NULL AND p.manifest->'frontend'<>'null'::jsonb)
                ORDER BY p.plugin,p.version_precedence,p.architecture)
            FROM registry_admission d JOIN registry_candidate p ON p.digest=d.candidate AND p.architecture=d.architecture
            WHERE d.organization=org AND NOT EXISTS (
                SELECT FROM registry_intent i WHERE i.organization=org AND i.plugin=p.plugin)
            AND NOT EXISTS (SELECT FROM registry_approval v WHERE v.organization=org AND v.plugin=p.plugin)
        ),'[]'::jsonb),'installations',coalesce((
            SELECT jsonb_agg(jsonb_build_object('pluginId',i.plugin,'requestId',i.request_id,
                'state',CASE WHEN e.plugin IS NOT NULL THEN 'active'
                    WHEN i.organization_generation=revision AND i.trust_generation=a.generation AND NOT EXISTS (
                        SELECT FROM registry_execution_observation observation WHERE observation.organization=i.organization
                            AND observation.request_id=i.request_id AND observation.state IN ('quarantined','cleaned')) THEN 'pending'
                    ELSE 'withdrawn' END) ORDER BY i.plugin,i.organization_generation DESC)
            FROM registry_install_receipt r JOIN registry_intent i
                ON i.organization=r.organization AND i.request_id=r.request_id::text
            LEFT JOIN registry_runtime_activation runtime ON runtime.organization=i.organization AND runtime.request_id=i.request_id
            LEFT JOIN registry_eligible_activation e ON e.organization=runtime.organization AND e.plugin=runtime.plugin
            WHERE r.organization=org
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
    SELECT p.* INTO c FROM registry_admission d
        JOIN registry_candidate p ON p.digest=d.candidate AND p.architecture=d.architecture
        WHERE d.organization=org AND p.digest=command_data->>'candidate' AND p.architecture=command_data->>'architecture';
    IF NOT FOUND THEN RETURN jsonb_build_object('code','CANDIDATE_UNKNOWN'); END IF;
    IF EXISTS (SELECT FROM registry_intent WHERE organization=org AND plugin=c.plugin)
        OR EXISTS (SELECT FROM registry_approval WHERE organization=org AND plugin=c.plugin)
        THEN RETURN jsonb_build_object('code','OPERATION_CONFLICT'); END IF;
    RETURN jsonb_build_object('plugin',c.plugin,'manifest',c.manifest,'workloads',c.workloads,
        'generation',revision,'trustGeneration',a.generation,'trust',a.trust,'active',coalesce((
            SELECT jsonb_agg(jsonb_build_array(p.digest,p.manifest))
            FROM registry_eligible_activation e JOIN registry_candidate p ON p.digest=e.candidate AND p.architecture=e.architecture
            WHERE e.organization=org AND e.plugin<>c.plugin AND e.architecture=c.architecture
        ),'[]'::jsonb));
END;
$$;
REVOKE ALL ON FUNCTION registry_browser_install_state(text,uuid,text,text,text,timestamptz,jsonb,boolean) FROM PUBLIC,fp_registry_runtime;
GRANT EXECUTE ON FUNCTION registry_browser_install_state(text,uuid,text,text,text,timestamptz,jsonb,boolean) TO fp_registry_runtime;

CREATE FUNCTION registry_save_browser_install(org text, acting uuid, signing_issuer text, signing_key text,
    signing_pem text, deadline timestamptz, command_data jsonb, plan jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    state jsonb;
    command_id uuid := (command_data->>'requestId')::uuid;
    candidate_key text := command_data->>'candidate';
    selected_arch text := command_data->>'architecture';
    revision bigint;
    trust_revision bigint;
    plugin_id text;
BEGIN
    state := registry_browser_install_state(org,acting,signing_issuer,signing_key,signing_pem,deadline,command_data,true);
    IF state ? 'code' OR state ? 'accepted' THEN RETURN state; END IF;
    revision := (state->>'generation')::bigint + 1;
    trust_revision := (state->>'trustGeneration')::bigint;
    plugin_id := state->>'plugin';
    IF (plan->>'generation')::bigint IS DISTINCT FROM revision
        OR (plan->>'trustGeneration')::bigint IS DISTINCT FROM trust_revision
        THEN RETURN jsonb_build_object('code','STALE_GENERATION'); END IF;
    INSERT INTO registry_approval VALUES(org,plugin_id,candidate_key,selected_arch,trust_revision,
        command_data->'grants',(command_data->>'frontend')::boolean);
    UPDATE registry_organization SET generation=revision WHERE organization=org;
    INSERT INTO registry_intent VALUES(org,command_id::text,plugin_id,candidate_key,selected_arch,revision,trust_revision,plan);
    INSERT INTO registry_execution_fence(organization,request_id,nonce) VALUES(org,command_id::text,gen_random_uuid());
    INSERT INTO registry_install_receipt VALUES(org,command_id,acting,command_data);
    INSERT INTO registry_journal(operator,action,subject) VALUES
        (acting::text,'approve',org||'/'||plugin_id||'/'||candidate_key),
        (acting::text,'intent',command_id::text),
        (acting::text,'prepare-execution',command_id::text);
    RETURN jsonb_build_object('requestId',command_id,'accepted',true);
END;
$$;
REVOKE ALL ON FUNCTION registry_save_browser_install(text,uuid,text,text,text,timestamptz,jsonb,jsonb) FROM PUBLIC,fp_registry_runtime;
GRANT EXECUTE ON FUNCTION registry_save_browser_install(text,uuid,text,text,text,timestamptz,jsonb,jsonb) TO fp_registry_runtime;
