-- Issue #124: a plugin uninstalled from an organization, with its data retained or purged, can be installed again.
-- Its intents stay as history, but every install path refused the plugin as long as any intent of it existed, so
-- Available plugins answered OPERATION_CONFLICT. An intent no longer holds the plugin once a completed uninstall at
-- or after its organization generation retired it (as registry_native_release_candidates' 'enable' and
-- registry_database_drop_eligible already read it). The install paths now refuse the plugin only while it is held:
-- approved, an intent not retired by a completed uninstall (installed, disabled or uninstall pending), or a
-- confirmed purge of its retained data not yet completed, as the operator's catalog approve refuses PURGE_PENDING.
-- A reinstall after a retained uninstall reattaches the plugin's provisioned database; after a completed purge the
-- controller drops the database once no organization holds the plugin (0031), and the reinstall provisions afresh.

-- Whether plugin_id is held in org, so that no new installation of it may be recorded.
CREATE FUNCTION registry_plugin_held(org text, plugin_id text) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT EXISTS (SELECT FROM registry_approval WHERE organization=org AND plugin=plugin_id)
        OR EXISTS (SELECT FROM registry_intent i WHERE i.organization=org AND i.plugin=plugin_id
            AND NOT EXISTS (SELECT FROM registry_uninstall u WHERE u.organization=org AND u.plugin=plugin_id
                AND u.completed_at IS NOT NULL AND u.generation>=i.organization_generation))
        OR EXISTS (SELECT FROM registry_purge WHERE organization=org AND plugin=plugin_id
            AND confirmed_at IS NOT NULL AND completed_at IS NULL)
$$;
REVOKE ALL ON FUNCTION registry_plugin_held(text,text) FROM PUBLIC,fp_registry_runtime;

-- As in 0021; an install is offered unless the plugin is held.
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
        WHEN 'enable' THEN EXISTS (
            SELECT FROM registry_activation_history history JOIN registry_intent i USING (organization,request_id)
            WHERE history.organization=org AND history.plugin=p.plugin
                AND history.candidate=p.digest AND history.architecture=p.architecture
                AND i.organization_generation=(SELECT max(latest.organization_generation)
                    FROM registry_activation_history h JOIN registry_intent latest USING (organization,request_id)
                    WHERE h.organization=org AND h.plugin=p.plugin)
                AND NOT EXISTS (SELECT FROM registry_uninstall u WHERE u.organization=org AND u.plugin=p.plugin
                    AND u.generation>=i.organization_generation AND u.completed_at IS NOT NULL))
            AND NOT EXISTS (SELECT FROM registry_approval v WHERE v.organization=org AND v.plugin=p.plugin)
        ELSE false
    END
    AND NOT EXISTS (SELECT FROM registry_uninstall u WHERE u.organization=org AND u.plugin=p.plugin AND u.completed_at IS NULL)
    AND NOT EXISTS (SELECT FROM registry_purge u WHERE u.organization=org AND u.plugin=p.plugin
        AND u.confirmed_at IS NOT NULL AND u.completed_at IS NULL)
$$;

-- As in 0030; an install is refused only while the plugin is held.
CREATE OR REPLACE FUNCTION registry_record_source_install(org text, actor_id uuid, request uuid, command jsonb, inputs jsonb,
    source_name text, plugin_id text, release text, arch text, candidate_key text, operation text, runtime_target text,
    expected bigint, signing_issuer text, signing_key text, signing_pem text, deadline timestamptz) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    existing registry_source_install%ROWTYPE;
    revision bigint;
    sealed bigint;
BEGIN
    PERFORM FROM registry_controller_key WHERE organization=org AND issuer=signing_issuer AND key_id=signing_key
        AND public_key=signing_pem AND allow_catalog_admin AND NOT withdrawn FOR SHARE;
    IF NOT FOUND OR NOT registry_source_install_signer(org,signing_issuer,signing_key,signing_pem,deadline) THEN
        RETURN jsonb_build_object('code','ACCESS_DENIED');
    END IF;
    IF operation NOT IN ('install','upgrade') OR jsonb_typeof(inputs)<>'array' THEN
        RETURN jsonb_build_object('code','INVALID_REQUEST');
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('source-install/'||request::text,0));
    SELECT * INTO existing FROM registry_source_install WHERE request_id=request;
    IF FOUND THEN
        IF existing.organization=org AND existing.actor=actor_id AND existing.command=command THEN
            RETURN jsonb_build_object('requestId',request,'accepted',true);
        END IF;
        RETURN jsonb_build_object('code','IDEMPOTENCY_CONFLICT');
    END IF;
    IF EXISTS (SELECT FROM registry_install_receipt WHERE request_id=request)
        OR EXISTS (SELECT FROM registry_intent WHERE organization=org AND request_id=request::text)
        OR EXISTS (SELECT FROM registry_fetch_job WHERE id=request) THEN
        RETURN jsonb_build_object('code','IDEMPOTENCY_CONFLICT');
    END IF;
    PERFORM FROM registry_source WHERE name=source_name AND enabled FOR SHARE;
    IF NOT FOUND THEN RETURN jsonb_build_object('code','SOURCE_DISABLED'); END IF;
    INSERT INTO registry_organization VALUES (org,0) ON CONFLICT DO NOTHING;
    SELECT generation INTO revision FROM registry_organization WHERE organization=org FOR UPDATE;
    IF revision<>expected THEN RETURN jsonb_build_object('code','STALE_GENERATION'); END IF;
    IF EXISTS (SELECT FROM registry_source_install WHERE organization=org AND plugin=plugin_id AND state='fetching')
        OR (operation='install' AND registry_plugin_held(org,plugin_id))
        OR (operation='upgrade' AND NOT EXISTS (SELECT FROM registry_eligible_activation
            WHERE organization=org AND plugin=plugin_id AND architecture=arch AND candidate<>candidate_key))
    THEN
        RETURN jsonb_build_object('code','OPERATION_CONFLICT');
    END IF;
    SELECT coalesce(sum(octet_length(decode(item->>'ciphertext','base64'))),0) INTO sealed
        FROM jsonb_array_elements(inputs) item;
    IF sealed > 65536 THEN RETURN jsonb_build_object('code','INPUT_TOO_LARGE'); END IF;
    INSERT INTO registry_source_install (organization,request_id,actor,operation,source,plugin,version,architecture,
        candidate,command,target,signing_issuer,signing_key,signing_pem,state)
    VALUES (org,request,actor_id,operation,source_name,plugin_id,release,arch,candidate_key,command,runtime_target,
        signing_issuer,signing_key,signing_pem,'fetching');
    INSERT INTO registry_pending_input (organization,request_id,reference,encapsulated,ciphertext)
    SELECT org,request,item->>'reference',decode(item->>'encapsulated','base64'),decode(item->>'ciphertext','base64')
        FROM jsonb_array_elements(inputs) item;
    INSERT INTO registry_fetch_job (id,source,plugin,version,architecture,state,created_by)
        VALUES (request,source_name,plugin_id,release,arch,'queued',actor_id::text);
    INSERT INTO registry_journal(operator,action,subject) VALUES (actor_id::text,'source-'||operation,
        org||'/'||plugin_id||'/'||release||'/'||arch||' '||source_name||' '||request::text);
    RETURN jsonb_build_object('requestId',request,'accepted',true);
END;
$$;

-- As in 0031; an install is refused only while the plugin is held.
CREATE OR REPLACE FUNCTION registry_save_source_install(org text, request uuid, plan jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    claim registry_source_install%ROWTYPE;
    job registry_fetch_job%ROWTYPE;
    trust_revision bigint;
    revision bigint;
    receipt jsonb;
BEGIN
    SELECT * INTO claim FROM registry_source_install WHERE organization=org AND request_id=request FOR UPDATE;
    IF NOT FOUND OR claim.state<>'fetching' OR pg_is_in_recovery() THEN RETURN jsonb_build_object('code','LEASE_LOST'); END IF;
    SELECT * INTO job FROM registry_fetch_job WHERE id=request;
    IF NOT FOUND OR job.state<>'staged' THEN RETURN jsonb_build_object('code','LEASE_LOST'); END IF;
    IF job.candidate<>claim.candidate OR plan->>'candidate'<>claim.candidate OR plan->>'plugin'<>claim.plugin
        OR plan->>'architecture'<>claim.architecture OR plan->>'requestId'<>request::text OR plan->>'organization'<>org
        OR (plan ? 'inputs' AND plan->'inputs' IS DISTINCT FROM jsonb_build_object(
            'egress',coalesce(claim.command->'egress','{}'::jsonb),'secrets',coalesce(claim.command->'secrets','{}'::jsonb)))
    THEN
        RETURN jsonb_build_object('code','ARTIFACT_MISMATCH');
    END IF;
    PERFORM FROM registry_controller_key WHERE organization=org AND issuer=claim.signing_issuer AND key_id=claim.signing_key
        AND public_key=claim.signing_pem AND allow_catalog_admin AND NOT withdrawn FOR SHARE;
    IF NOT FOUND THEN RETURN jsonb_build_object('code','ACCESS_DENIED'); END IF;
    SELECT generation INTO trust_revision FROM registry_authority WHERE singleton FOR UPDATE;
    INSERT INTO registry_organization VALUES (org,0) ON CONFLICT DO NOTHING;
    SELECT generation INTO revision FROM registry_organization WHERE organization=org FOR UPDATE;
    IF (plan->>'generation')::bigint IS DISTINCT FROM revision+1
        OR (plan->>'trustGeneration')::bigint IS DISTINCT FROM trust_revision THEN
        RETURN jsonb_build_object('code','STALE_GENERATION');
    END IF;
    IF (claim.operation='install' AND registry_plugin_held(org,claim.plugin))
        OR (claim.operation='upgrade' AND NOT EXISTS (SELECT FROM registry_eligible_activation
            WHERE organization=org AND plugin=claim.plugin AND architecture=claim.architecture AND candidate<>claim.candidate))
    THEN
        RETURN jsonb_build_object('code','OPERATION_CONFLICT');
    END IF;
    INSERT INTO registry_admission VALUES (org,claim.candidate,claim.architecture,claim.actor) ON CONFLICT DO NOTHING;
    IF FOUND THEN
        INSERT INTO registry_journal(operator,action,subject)
            VALUES (claim.actor::text,'admit-package',org||'/'||claim.plugin||'/'||claim.candidate);
    END IF;
    IF claim.operation='upgrade' THEN
        INSERT INTO registry_release_transition VALUES (org,claim.plugin) ON CONFLICT DO NOTHING;
    END IF;
    INSERT INTO registry_approval(organization,plugin,candidate,architecture,trust_generation,grants,frontend,inputs)
    VALUES (org,claim.plugin,claim.candidate,claim.architecture,trust_revision,plan->'grants',
        (claim.command->>'frontend')::boolean,plan->'inputs')
    ON CONFLICT (organization,plugin) DO UPDATE SET candidate=excluded.candidate,architecture=excluded.architecture,
        trust_generation=excluded.trust_generation,grants=excluded.grants,frontend=excluded.frontend,inputs=excluded.inputs;
    UPDATE registry_organization SET generation=revision+1 WHERE organization=org;
    INSERT INTO registry_intent VALUES (org,request::text,claim.plugin,claim.candidate,claim.architecture,revision+1,
        trust_revision,plan);
    INSERT INTO registry_execution_fence(organization,request_id,nonce) VALUES (org,request::text,gen_random_uuid());
    receipt := jsonb_build_object('candidate',claim.candidate,'architecture',claim.architecture,'generation',revision,
        'requestId',request::text,'grants',plan->'grants','frontend',(claim.command->>'frontend')::boolean);
    IF claim.target IS NOT NULL THEN receipt := receipt || jsonb_build_object('target',claim.target); END IF;
    IF claim.operation<>'install' THEN receipt := receipt || jsonb_build_object('operation',claim.operation); END IF;
    INSERT INTO registry_install_receipt VALUES (org,request,claim.actor,receipt);
    UPDATE registry_source_install SET state='approved',updated_at=clock_timestamp() WHERE organization=org AND request_id=request;
    INSERT INTO registry_journal(operator,action,subject) VALUES
        (claim.actor::text,CASE WHEN claim.operation='install' THEN 'approve' ELSE 'approve-'||claim.operation END,
            org||'/'||claim.plugin||'/'||claim.candidate),
        (claim.actor::text,'intent',request::text),
        (claim.actor::text,'prepare-execution',request::text);
    RETURN jsonb_build_object('requestId',request,'accepted',true);
END;
$$;
