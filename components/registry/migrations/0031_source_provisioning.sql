-- Integration of PRD 0031 increments 3, 4 and 6: source installations are provisioned from their manifest, a
-- provisioned database is dropped once the last organization holding the plugin has purged it, and the Shell's
-- Sources view requests index refreshes that the fetcher performs.

-- A source installation's approval records the confirmed input bindings, as the Shell install does (handoff 1.12),
-- so that the intent carries the provisioning plan. The fetcher builds the plan; its inputs must be the confirmed
-- ones.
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
    IF (claim.operation='install' AND (EXISTS (SELECT FROM registry_intent WHERE organization=org AND plugin=claim.plugin)
            OR EXISTS (SELECT FROM registry_approval WHERE organization=org AND plugin=claim.plugin)))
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

-- Plugins whose database the controller provisioned. The database is shared by every organization that installs
-- the plugin. 'dropping' while a controller drops it, during which no provisioning step of the plugin may start.
CREATE TABLE registry_provisioned_database (
    plugin text PRIMARY KEY CHECK (length(plugin) <= 128),
    state text NOT NULL CHECK (state IN ('provisioned','dropping','dropped')),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
REVOKE ALL ON registry_provisioned_database FROM PUBLIC,fp_registry_runtime;

-- Whether the plugin's database may be dropped: no organization holds an approval for the plugin or a source
-- installation still fetching it, and every organization that had an intent for it completed a retained-data
-- purge of an uninstallation made at or after its last intent.
CREATE FUNCTION registry_database_drop_eligible(plugin_id text) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT NOT EXISTS (SELECT FROM registry_approval WHERE plugin=plugin_id)
        AND NOT EXISTS (SELECT FROM registry_source_install WHERE plugin=plugin_id AND state='fetching')
        AND NOT EXISTS (
            SELECT FROM (SELECT organization,max(organization_generation) AS generation FROM registry_intent
                WHERE plugin=plugin_id GROUP BY organization) held
            WHERE NOT EXISTS (SELECT FROM registry_purge p JOIN registry_uninstall u
                    ON u.organization=p.organization AND u.request_id=p.uninstall
                WHERE p.organization=held.organization AND p.plugin=plugin_id AND p.completed_at IS NOT NULL
                    AND u.plugin=plugin_id AND u.completed_at IS NOT NULL AND u.generation>=held.generation))
$$;
REVOKE ALL ON FUNCTION registry_database_drop_eligible(text) FROM PUBLIC,fp_registry_runtime;

-- As in 0029, and: starting any step of a plugin whose database is being dropped is refused, and starting its roles
-- step records the plugin as provisioned.
CREATE OR REPLACE FUNCTION registry_record_provisioning(org text, operation text, fence text, runtime_target text,
    step_name text, step_state text, failure text, signing_issuer text, signing_key text, signing_pem text,
    deadline timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    current_trust bigint;
    current_org bigint;
    plugin_id text;
    database_state text;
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
    SELECT i.plugin INTO plugin_id FROM registry_execution_fence f JOIN registry_intent i USING (organization,request_id)
        WHERE f.organization=org AND f.request_id=operation AND f.nonce::text=fence
          AND i.organization_generation=current_org AND i.trust_generation=current_trust
          AND i.snapshot ? 'provisioning'
          AND NOT EXISTS (SELECT FROM registry_execution_observation o WHERE o.organization=f.organization
              AND o.request_id=f.request_id AND o.target=runtime_target AND o.state IN ('quarantined','cleaned'));
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF step_state = 'running' THEN
        SELECT state INTO database_state FROM registry_provisioned_database WHERE plugin=plugin_id FOR UPDATE;
        IF database_state = 'dropping' THEN RETURN NULL; END IF;
        IF step_name = 'roles' AND database_state IS DISTINCT FROM 'provisioned' THEN
            INSERT INTO registry_provisioned_database(plugin,state) VALUES (plugin_id,'provisioned')
                ON CONFLICT (plugin) DO UPDATE SET state='provisioned',updated_at=clock_timestamp();
        END IF;
    END IF;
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

-- Controller: the drop of provisioned databases. 'list' returns the plugins whose database may be dropped (and any
-- whose drop a controller claimed but did not finish); 'claim' marks one as dropping if it still may be dropped;
-- 'dropped' records the drop the claim allowed. Any controller key of an organization (no activation, route or
-- catalog flag) may drop, since the database belongs to no single organization. NULL when refused.
CREATE FUNCTION registry_database_drop(org text, runtime_target text, operation text, plugin_id text,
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
    IF operation='list' THEN
        RETURN jsonb_build_object('target',runtime_target,'plugins',coalesce((SELECT jsonb_agg(plugin ORDER BY plugin)
            FROM registry_provisioned_database WHERE state='dropping'
                OR (state='provisioned' AND registry_database_drop_eligible(plugin))),'[]'::jsonb));
    ELSIF operation='claim' THEN
        PERFORM 1 FROM registry_authority WHERE singleton FOR SHARE;
        UPDATE registry_provisioned_database SET state='dropping',updated_at=clock_timestamp()
            WHERE plugin=plugin_id AND (state='dropping' OR (state='provisioned' AND registry_database_drop_eligible(plugin)));
        IF NOT FOUND THEN RETURN jsonb_build_object('target',runtime_target,'plugin',plugin_id,'claimed',false); END IF;
        INSERT INTO registry_journal(operator,action,subject) VALUES (signing_issuer,'database-drop-claimed',plugin_id);
        RETURN jsonb_build_object('target',runtime_target,'plugin',plugin_id,'claimed',true);
    ELSIF operation='dropped' THEN
        UPDATE registry_provisioned_database SET state='dropped',updated_at=clock_timestamp()
            WHERE plugin=plugin_id AND state='dropping';
        IF FOUND THEN
            INSERT INTO registry_journal(operator,action,subject) VALUES (signing_issuer,'database-dropped',plugin_id);
        END IF;
        RETURN jsonb_build_object('target',runtime_target,'plugin',plugin_id,
            'dropped',EXISTS (SELECT FROM registry_provisioned_database WHERE plugin=plugin_id AND state='dropped'));
    END IF;
    RETURN NULL;
END;
$$;

-- The Sources view with each source's refresh state.
CREATE OR REPLACE FUNCTION registry_browser_sources(org text, signing_issuer text, signing_key text, signing_pem text,
    deadline timestamptz) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
    IF NOT registry_trust_admin_signer(org,signing_issuer,signing_key,signing_pem,deadline) THEN RETURN NULL; END IF;
    RETURN jsonb_build_object('revision',(SELECT generation FROM registry_source_state WHERE singleton),
        'sources',coalesce((SELECT jsonb_agg(jsonb_build_object('name',s.name,'url',s.url,'fingerprint',s.fingerprint,
            'enabled',s.enabled,'privateNetwork',s.private_network,'serial',s.last_serial,'indexDigest',i.digest,
            'expired',i.expired,
            'fetchedAt',to_char(i.fetched_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"'),
            'busy',EXISTS (SELECT FROM registry_fetch_job j WHERE j.source=s.name AND j.state IN ('queued','fetching')),
            'refresh',CASE WHEN r.source IS NULL THEN NULL ELSE jsonb_build_object('state',r.state,'code',r.code) END)
            ORDER BY s.name)
        FROM registry_source s LEFT JOIN registry_source_index i ON i.source=s.name
        LEFT JOIN registry_source_refresh r ON r.source=s.name),'[]'::jsonb));
END;
$$;

-- Queues a refresh of one enabled source unless one was requested within the hour (a minute while the source has no
-- verified index). True when queued.
CREATE FUNCTION registry_queue_source_refresh(source_name text, actor_id uuid) RETURNS boolean
LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
    INSERT INTO registry_source_refresh AS r (source,state,requested_by)
    SELECT s.name,'queued',actor_id FROM registry_source s WHERE s.name=source_name AND s.enabled
    ON CONFLICT (source) DO UPDATE SET state='queued',code=NULL,requested_at=clock_timestamp(),
        requested_by=excluded.requested_by,attempts=0,lease_until=NULL,completed_at=NULL
        WHERE r.state IN ('done','refused') AND r.requested_at <= clock_timestamp()
            - CASE WHEN r.state='done' AND EXISTS (SELECT FROM registry_source_index i WHERE i.source=r.source)
                THEN interval '1 hour' ELSE interval '1 minute' END;
    RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION registry_queue_source_refresh(text,uuid) FROM PUBLIC,fp_registry_runtime;

-- As in 0028, with operation refresh, which queues a refresh of the named source for the fetcher. Adding or enabling a
-- source from the Shell also queues its first refresh; only a refresh reports whether one was queued.
CREATE OR REPLACE FUNCTION registry_browser_change_source(org text, actor_id uuid, request uuid, expected bigint,
    change jsonb, signing_issuer text, signing_key text, signing_pem text, deadline timestamptz) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    operation text := change->>'operation';
    source_name text := change->>'name';
    source_key text := change->>'fingerprint';
    existing registry_source%ROWTYPE;
    replay jsonb;
    revised bigint;
    queued boolean := false;
BEGIN
    IF NOT registry_trust_admin_signer(org,signing_issuer,signing_key,signing_pem,deadline) THEN
        RETURN jsonb_build_object('code','ACCESS_DENIED');
    END IF;
    IF operation NOT IN ('add','enable','disable','remove','refresh') OR source_name IS NULL
        OR source_key !~ '^[0-9a-f]{64}$' THEN
        RETURN jsonb_build_object('code','INVALID_REQUEST');
    END IF;
    replay := registry_trust_admin_replay(org,request,actor_id,change);
    IF replay IS NOT NULL THEN RETURN replay; END IF;
    PERFORM 1 FROM registry_source_state WHERE singleton AND generation=expected FOR UPDATE;
    IF NOT FOUND THEN RETURN jsonb_build_object('code','STALE_GENERATION'); END IF;
    SELECT * INTO existing FROM registry_source WHERE name=source_name FOR UPDATE;
    IF operation='add' THEN
        IF FOUND OR EXISTS (SELECT FROM registry_source WHERE url=change->>'url') THEN
            RETURN jsonb_build_object('code','SOURCE_CONFLICT');
        END IF;
        INSERT INTO registry_source (name,url,fingerprint,private_network,added_by)
            VALUES (source_name,change->>'url',source_key,(change->>'privateNetwork')::boolean,actor_id::text);
        INSERT INTO registry_journal(operator,action,subject)
            VALUES (actor_id::text,'source-add',source_name||' '||(change->>'url')||' '||source_key);
        queued := registry_queue_source_refresh(source_name,actor_id);
    ELSE
        IF NOT FOUND THEN RETURN jsonb_build_object('code','SOURCE_UNKNOWN'); END IF;
        IF existing.fingerprint<>source_key THEN RETURN jsonb_build_object('code','SOURCE_CONFLICT'); END IF;
        IF operation='refresh' THEN
            IF NOT existing.enabled THEN RETURN jsonb_build_object('code','SOURCE_DISABLED'); END IF;
            queued := registry_queue_source_refresh(source_name,actor_id);
            IF queued THEN
                INSERT INTO registry_journal(operator,action,subject)
                    VALUES (actor_id::text,'source-refresh',source_name||' '||source_key);
            END IF;
        ELSIF operation='remove' THEN
            IF EXISTS (SELECT FROM registry_fetch_job WHERE source=source_name AND state IN ('queued','fetching')) THEN
                RETURN jsonb_build_object('code','SOURCE_BUSY');
            END IF;
            DELETE FROM registry_source WHERE name=source_name;
        ELSE
            UPDATE registry_source SET enabled=(operation='enable') WHERE name=source_name;
            IF operation='enable' THEN queued := registry_queue_source_refresh(source_name,actor_id); END IF;
        END IF;
        IF operation<>'refresh' THEN
            INSERT INTO registry_journal(operator,action,subject)
                VALUES (actor_id::text,'source-'||operation,source_name||' '||source_key);
        END IF;
    END IF;
    -- A refresh changes no configuration, so it is neither audited nor given a receipt; it may be repeated.
    IF operation='refresh' THEN
        RETURN jsonb_build_object('revision',expected,'queued',queued);
    END IF;
    INSERT INTO registry_audit_outbox(organization,actor,action,target,request_id)
        VALUES (org,actor_id,'fp.registry.source.'||operation,source_name||':'||source_key,request);
    SELECT generation INTO revised FROM registry_source_state WHERE singleton;
    INSERT INTO registry_trust_admin_receipt VALUES (org,request,actor_id,change,revised);
    RETURN jsonb_build_object('revision',revised);
END;
$$;

-- As in 0030, with the parameter `operation` qualified: registry_source_install has a column of that name, so the
-- unqualified reference was ambiguous and every take failed.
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
        JOIN registry_source_install s ON s.organization=f.organization AND s.request_id::text=f.request_id
        WHERE f.organization=org AND f.request_id=registry_take_pending_inputs.operation AND f.nonce::text=fence AND s.target=runtime_target
          AND i.organization_generation=g.generation AND i.trust_generation=a.generation;
    IF NOT FOUND THEN RETURN NULL; END IF;
    RETURN jsonb_build_object('target',runtime_target,'inputs',coalesce((SELECT jsonb_agg(jsonb_build_object(
            'pluginId',s.plugin,'reference',p.reference,'encapsulated',translate(encode(p.encapsulated,'base64'),E'\n',''),
            'ciphertext',translate(encode(p.ciphertext,'base64'),E'\n','')) ORDER BY p.reference)
        FROM registry_pending_input p JOIN registry_source_install s USING (organization,request_id)
        WHERE p.organization=org AND p.request_id::text=registry_take_pending_inputs.operation),'[]'::jsonb));
END;
$$;

REVOKE ALL ON FUNCTION registry_database_drop(text,text,text,text,text,text,text,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION registry_database_drop(text,text,text,text,text,text,text,timestamptz) TO fp_registry_runtime;
