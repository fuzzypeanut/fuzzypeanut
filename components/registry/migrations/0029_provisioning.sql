-- Manifest-driven provisioning by the deployment controller (PRD 0031 increment 4, contracts/registry/handoff-v1.md 1.12).
-- An approval may record how the platform supplies each declared input: an egress binding from each requested
-- profile to an operator profile, and the source of each secret (generated, administrator or operator). Intents
-- created from such an approval carry `inputs` and `provisioning`, and the controller provisions their fence
-- before it reconciles it. Approvals without inputs keep the operator-provisioned path unchanged.
ALTER TABLE registry_approval ADD COLUMN inputs jsonb CHECK (inputs IS NULL OR jsonb_typeof(inputs) = 'object');

CREATE TABLE registry_provisioning (
    organization text NOT NULL,
    request_id text NOT NULL,
    step text NOT NULL CHECK (step ~ '^(roles|database|grants|migration:[a-z][a-z0-9-]{0,62}|runtime-credential|generated-secrets|egress|done)$'),
    state text NOT NULL CHECK (state IN ('running','done','failed')),
    code text CHECK (code IN ('DATABASE_PROVISIONING_FAILED','MIGRATION_FAILED','INPUT_REQUIRED','EGRESS_BINDING_REQUIRED')),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (organization,request_id,step),
    FOREIGN KEY (organization,request_id) REFERENCES registry_execution_fence ON DELETE CASCADE,
    CHECK ((state = 'failed') = (code IS NOT NULL))
);
REVOKE ALL ON registry_provisioning FROM PUBLIC,fp_registry_runtime;

-- Records one provisioning step for an exact current fence that carries a provisioning plan. Only the
-- organization's controller key (no activation, route or catalog flag) may report. A repeated report changes
-- nothing and appends no journal entry.
CREATE FUNCTION registry_record_provisioning(org text, operation text, fence text, runtime_target text,
    step_name text, step_state text, failure text, signing_issuer text, signing_key text, signing_pem text,
    deadline timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    current_trust bigint;
    current_org bigint;
    previous registry_provisioning%ROWTYPE;
BEGIN
    IF runtime_target NOT IN ('compose','kubernetes') OR pg_is_in_recovery() OR clock_timestamp() >= deadline
        OR step_state NOT IN ('running','done','failed') OR ((step_state = 'failed') <> (failure IS NOT NULL))
        THEN RETURN NULL; END IF;
    SELECT generation INTO current_trust FROM registry_authority WHERE singleton FOR SHARE;
    SELECT generation INTO current_org FROM registry_organization WHERE organization=org FOR SHARE;
    PERFORM FROM registry_controller_key WHERE issuer=signing_issuer AND organization=org AND key_id=signing_key
        AND public_key=signing_pem AND NOT withdrawn AND NOT allow_activation AND NOT allow_route_lookup
        AND NOT allow_catalog_admin FOR SHARE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    PERFORM FROM registry_execution_fence f JOIN registry_intent i USING (organization,request_id)
        WHERE f.organization=org AND f.request_id=operation AND f.nonce::text=fence
          AND i.organization_generation=current_org AND i.trust_generation=current_trust
          AND i.snapshot ? 'provisioning'
          AND NOT EXISTS (SELECT FROM registry_execution_observation o WHERE o.organization=f.organization
              AND o.request_id=f.request_id AND o.target=runtime_target AND o.state IN ('quarantined','cleaned'));
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT * INTO previous FROM registry_provisioning WHERE organization=org AND request_id=operation AND step=step_name
        FOR UPDATE;
    IF NOT FOUND OR previous.state IS DISTINCT FROM step_state OR previous.code IS DISTINCT FROM failure THEN
        INSERT INTO registry_provisioning(organization,request_id,step,state,code) VALUES(org,operation,step_name,step_state,failure)
            ON CONFLICT (organization,request_id,step) DO UPDATE SET state=excluded.state,code=excluded.code,
                updated_at=clock_timestamp();
        IF step_state <> 'running' THEN
            INSERT INTO registry_journal(operator,action,subject) VALUES(signing_issuer,'provisioning',
                org||'/'||operation||'/'||step_name||'/'||step_state||coalesce('/'||failure,''));
        END IF;
    END IF;
    RETURN jsonb_build_object('target',runtime_target,'step',step_name,'state',step_state);
END;
$$;
REVOKE ALL ON FUNCTION registry_record_provisioning(text,text,text,text,text,text,text,text,text,text,timestamptz) FROM PUBLIC,fp_registry_runtime;
GRANT EXECUTE ON FUNCTION registry_record_provisioning(text,text,text,text,text,text,text,text,text,text,timestamptz) TO fp_registry_runtime;

-- Whether a fence may be reconciled: it carries no provisioning plan, or its provisioning reported done.
CREATE FUNCTION registry_provisioning_complete(org text, operation text, plan jsonb) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT NOT (plan ? 'provisioning') OR EXISTS (SELECT FROM registry_provisioning p
        WHERE p.organization=org AND p.request_id=operation AND p.step='done' AND p.state='done')
$$;
REVOKE ALL ON FUNCTION registry_provisioning_complete(text,text,jsonb) FROM PUBLIC,fp_registry_runtime;

-- The reconcile queue now releases a fence only once its provisioning is done. Activation is unchanged: it
-- already requires a running observation, which only a reconciled fence can have.
CREATE OR REPLACE FUNCTION registry_native_controller_queue(org text, runtime_target text, activation boolean, signing_issuer text, signing_key text,
    signing_pem text, deadline timestamptz)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT jsonb_build_object('organization',org,'target',runtime_target,'installations',coalesce((
        SELECT jsonb_agg(jsonb_build_object('requestId',queue.request_id,'fence',queue.nonce)
            ORDER BY queue.organization_generation,queue.request_id)
        FROM (
            SELECT i.request_id,f.nonce,i.organization_generation
            FROM registry_install_receipt r
            JOIN registry_intent i ON i.organization=r.organization AND i.request_id=r.request_id::text
            JOIN registry_execution_fence f ON f.organization=i.organization AND f.request_id=i.request_id
            JOIN registry_organization g ON g.organization=i.organization
            CROSS JOIN registry_authority a
            WHERE r.organization=org AND r.command->>'target'=runtime_target
            AND (activation OR registry_provisioning_complete(i.organization,i.request_id,i.snapshot))
            AND (NOT activation OR (i.organization_generation=g.generation AND i.trust_generation=a.generation AND EXISTS (
                SELECT FROM registry_execution_observation running WHERE running.organization=i.organization
                    AND running.request_id=i.request_id AND running.target=runtime_target AND running.state='running')))
            AND NOT EXISTS (
                SELECT FROM registry_execution_observation o WHERE o.organization=i.organization
                    AND o.request_id=i.request_id AND o.target=runtime_target AND o.state='cleaned')
            AND NOT EXISTS (
                SELECT FROM registry_runtime_activation runtime JOIN registry_eligible_activation e USING(organization,plugin)
                WHERE runtime.organization=i.organization AND runtime.request_id=i.request_id AND runtime.target=runtime_target)
            ORDER BY i.organization_generation,i.request_id LIMIT 64
        ) queue
    ),'[]'::jsonb))
    WHERE runtime_target IN ('compose','kubernetes') AND NOT pg_is_in_recovery() AND clock_timestamp()<deadline
      AND EXISTS (
        SELECT FROM registry_controller_key WHERE organization=org AND issuer=signing_issuer AND key_id=signing_key
            AND public_key=signing_pem AND NOT withdrawn AND NOT allow_catalog_admin
            AND allow_activation=activation AND NOT allow_route_lookup)
$$;

-- Current fences of the adapter whose provisioning has not reported done, with the steps already done. Only the
-- controller key may list them.
CREATE FUNCTION registry_native_provisioning_queue(org text, runtime_target text, signing_issuer text, signing_key text,
    signing_pem text, deadline timestamptz)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT jsonb_build_object('organization',org,'target',runtime_target,'installations',coalesce((
        SELECT jsonb_agg(jsonb_build_object('requestId',queue.request_id,'fence',queue.nonce,'completed',queue.completed)
            ORDER BY queue.organization_generation,queue.request_id)
        FROM (
            SELECT i.request_id,f.nonce,i.organization_generation,coalesce((SELECT jsonb_agg(p.step ORDER BY p.step)
                FROM registry_provisioning p WHERE p.organization=i.organization AND p.request_id=i.request_id
                    AND p.state='done'),'[]'::jsonb) AS completed
            FROM registry_install_receipt r
            JOIN registry_intent i ON i.organization=r.organization AND i.request_id=r.request_id::text
            JOIN registry_execution_fence f ON f.organization=i.organization AND f.request_id=i.request_id
            JOIN registry_organization g ON g.organization=i.organization
            CROSS JOIN registry_authority a
            WHERE r.organization=org AND r.command->>'target'=runtime_target
            AND i.organization_generation=g.generation AND i.trust_generation=a.generation
            AND NOT registry_provisioning_complete(i.organization,i.request_id,i.snapshot)
            AND NOT EXISTS (
                SELECT FROM registry_execution_observation o WHERE o.organization=i.organization
                    AND o.request_id=i.request_id AND o.target=runtime_target AND o.state IN ('quarantined','cleaned'))
            ORDER BY i.organization_generation,i.request_id LIMIT 64
        ) queue
    ),'[]'::jsonb))
    WHERE runtime_target IN ('compose','kubernetes') AND NOT pg_is_in_recovery() AND clock_timestamp()<deadline
      AND EXISTS (
        SELECT FROM registry_controller_key WHERE organization=org AND issuer=signing_issuer AND key_id=signing_key
            AND public_key=signing_pem AND NOT withdrawn AND NOT allow_catalog_admin
            AND NOT allow_activation AND NOT allow_route_lookup)
$$;
REVOKE ALL ON FUNCTION registry_native_provisioning_queue(text,text,text,text,text,timestamptz) FROM PUBLIC,fp_registry_runtime;
GRANT EXECUTE ON FUNCTION registry_native_provisioning_queue(text,text,text,text,text,timestamptz) TO fp_registry_runtime;

-- A browser installation records the inputs its command carries; a reinstallation without them clears earlier ones.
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
BEGIN
    state := registry_browser_install_state(org,acting,signing_issuer,signing_key,signing_pem,deadline,command_data,true);
    IF state ? 'code' OR state ? 'accepted' THEN RETURN state; END IF;
    revision := (state->>'generation')::bigint + 1;
    trust_revision := (state->>'trustGeneration')::bigint;
    plugin_id := state->>'plugin';
    IF (plan->>'generation')::bigint IS DISTINCT FROM revision
        OR (plan->>'trustGeneration')::bigint IS DISTINCT FROM trust_revision
        OR (plan->'inputs') IS DISTINCT FROM (command_data->'inputs')
        THEN RETURN jsonb_build_object('code','STALE_GENERATION'); END IF;
    IF operation IN ('upgrade','rollback') THEN
        INSERT INTO registry_release_transition VALUES(org,plugin_id) ON CONFLICT DO NOTHING;
    END IF;
    INSERT INTO registry_approval(organization,plugin,candidate,architecture,trust_generation,grants,frontend,inputs)
    VALUES(org,plugin_id,candidate_key,selected_arch,trust_revision,command_data->'grants',
        (command_data->>'frontend')::boolean,command_data->'inputs')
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
