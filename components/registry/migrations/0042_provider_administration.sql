-- PRD 0054. Capability provider administration. A package offers capabilities under its own namespace. Its signed
-- provider declaration may also state that an offer implements another package's capability. That claim binds
-- nothing. An administrator holding platform.providers.manage selects the provider of a capability for one
-- organization, and only the selected provider then binds. Without a selection the native offer binds, as before.
-- A selection names the tested release. When that provider changes release or stops serving, the capability is
-- unavailable until an administrator tests and selects the current release. Nothing falls back silently.

CREATE TABLE registry_provider_state (
    organization text PRIMARY KEY,
    revision bigint NOT NULL CHECK (revision >= 0)
);
CREATE TABLE registry_provider_selection (
    organization text NOT NULL,
    capability text NOT NULL,
    plugin text NOT NULL,
    candidate text NOT NULL,
    actor uuid NOT NULL,
    selected_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (organization,capability)
);
-- The latest connection test of each offer. NULL code is a pass.
CREATE TABLE registry_provider_test (
    organization text NOT NULL,
    capability text NOT NULL,
    plugin text NOT NULL,
    candidate text NOT NULL,
    code text CHECK (code IN ('ROUTE_UNAVAILABLE','WORKLOAD_UNAVAILABLE')),
    actor uuid NOT NULL,
    tested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (organization,capability,plugin)
);
CREATE TABLE registry_provider_event (
    organization text NOT NULL,
    revision bigint NOT NULL,
    operation text NOT NULL CHECK (operation IN ('test','select','reset')),
    capability text NOT NULL,
    plugin text,
    candidate text,
    previous text,
    code text,
    actor uuid NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (organization,revision)
);
REVOKE ALL ON registry_provider_state,registry_provider_selection,registry_provider_test,registry_provider_event
    FROM PUBLIC,fp_registry_runtime;

-- Every capability a serving package offers here: under its own ID (native), and under the ID it says it implements.
CREATE VIEW registry_provider_offers AS
SELECT a.organization, a.architecture, a.plugin, a.candidate, package.manifest->>'name' AS name,
       package.manifest->>'version' AS package_version, offer.capability, offer.native,
       offered.value->>'version' AS version, route.value->>'prefix' AS path, route.value->'methods' AS methods,
       declaration.value AS declaration
FROM registry_serving_activation a
JOIN registry_candidate package ON package.digest=a.candidate AND package.architecture=a.architecture
JOIN registry_runtime_activation runtime ON runtime.organization=a.organization AND runtime.plugin=a.plugin
JOIN registry_intent intent ON intent.organization=runtime.organization AND intent.request_id=runtime.request_id
CROSS JOIN LATERAL jsonb_array_elements(package.manifest->'capabilities'->'provided') offered(value)
CROSS JOIN LATERAL jsonb_array_elements(intent.snapshot->'routingPlans') route(value)
LEFT JOIN LATERAL (
    SELECT value FROM jsonb_array_elements(package.manifest->'providerDeclarations')
    WHERE value->>'capability'=offered.value->>'id' LIMIT 1
) declaration ON true
CROSS JOIN LATERAL (VALUES (offered.value->>'id',true),(declaration.value->>'implements',false)) offer(capability,native)
WHERE offered.value->>'route'=route.value->>'routeId' AND route.value->'methods' ? 'GET'
  AND offer.capability IS NOT NULL;
REVOKE ALL ON registry_provider_offers FROM PUBLIC,fp_registry_runtime;

-- The offers that may bind: the selected release's, or the native one when nothing is selected.
CREATE VIEW registry_bound_offers AS
SELECT o.* FROM registry_provider_offers o
LEFT JOIN registry_provider_selection s ON s.organization=o.organization AND s.capability=o.capability
WHERE CASE WHEN s.plugin IS NULL THEN o.native ELSE s.plugin=o.plugin AND s.candidate=o.candidate END;
REVOKE ALL ON registry_bound_offers FROM PUBLIC;
GRANT SELECT ON registry_bound_offers TO fp_registry_runtime;

-- As in 0039, binding only what registry_bound_offers allows.
CREATE OR REPLACE VIEW registry_live_optional_routes AS
SELECT consumer.organization, consumer.plugin, consumer.candidate,
       declared.value->>'id' AS capability, declared.value->>'range' AS version_range,
       offered.version, offered.plugin AS provider, offered.candidate AS provider_candidate, offered.path
FROM registry_serving_activation consumer
JOIN registry_candidate package ON package.digest=consumer.candidate AND package.architecture=consumer.architecture
CROSS JOIN LATERAL jsonb_array_elements(package.manifest->'capabilities'->'consumed') declared(value)
LEFT JOIN registry_bound_offers offered ON offered.organization=consumer.organization
    AND offered.architecture=consumer.architecture AND offered.plugin<>consumer.plugin
    AND offered.capability=declared.value->>'id'
WHERE package.manifest->>'category'='application' AND declared.value->'optional'='true'::jsonb;

-- As in 0039, also listing the native configuration route of an infrastructure provider, which has no workspace.
CREATE OR REPLACE VIEW registry_browser_applications AS
SELECT * FROM (
    SELECT a.organization, a.plugin, a.candidate, c.manifest->>'name' AS label,
           p.route->>'prefix' AS path,
           CASE WHEN approval.frontend THEN c.manifest->'frontend' ELSE NULL END AS frontend,
           EXISTS (
               SELECT FROM jsonb_array_elements(c.manifest->'registrations'->'routes') AS declared(route)
               WHERE declared.route->>'prefix'=p.route->>'prefix'
                 AND declared.route->'contract'->>'path'='/contracts/plugin-configuration/v1.openapi.yaml'
                 AND p.route->'methods' ? 'PUT'
           ) AS configuration,
           c.manifest->'registrations'->'navigation' AS navigation
    FROM registry_serving_activation a
    JOIN registry_runtime_activation r USING (organization,plugin)
    JOIN registry_intent i ON i.organization=r.organization AND i.request_id=r.request_id
    JOIN registry_approval approval ON approval.organization=a.organization AND approval.plugin=a.plugin
    JOIN registry_candidate c ON c.digest=a.candidate AND c.architecture=a.architecture
    CROSS JOIN LATERAL jsonb_array_elements(i.snapshot->'routingPlans') AS p(route)
    WHERE p.route->'methods' ? 'GET' AND c.manifest->>'category' IN ('application','infrastructure-provider')
) listed
WHERE listed.configuration OR EXISTS (
    SELECT FROM registry_candidate c WHERE c.digest=listed.candidate AND c.manifest->>'category'='application');

-- A required consumer pins its provider in the intent. Refuse an intent whose pins disagree with the selections, so
-- a selection committed while the plan was computed cannot leave a stale binding. The writers hold the organization.
CREATE FUNCTION registry_check_provider_bindings() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
    IF EXISTS (
        SELECT FROM jsonb_each(NEW.snapshot->'bindings') binding
        LEFT JOIN registry_provider_selection s ON s.organization=NEW.organization AND s.capability=binding.key
        WHERE CASE WHEN s.plugin IS NULL THEN NOT starts_with(binding.key,(binding.value->>'plugin')||'.')
            ELSE (s.plugin,s.candidate) IS DISTINCT FROM (binding.value->>'plugin',binding.value->>'candidate') END
    ) THEN RAISE EXCEPTION 'capability provider selection changed'; END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION registry_check_provider_bindings() FROM PUBLIC,fp_registry_runtime;
CREATE TRIGGER registry_check_provider_bindings BEFORE INSERT ON registry_intent
    FOR EACH ROW EXECUTE FUNCTION registry_check_provider_bindings();

CREATE FUNCTION registry_provider_selections(org text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT coalesce(jsonb_object_agg(capability,jsonb_build_object('pluginId',plugin,'candidate',candidate)),'{}'::jsonb)
    FROM registry_provider_selection WHERE organization=org
$$;

-- The migration mode of what PLUGIN last ran for CAPABILITY in ORG, by declaration. NULL when it declares none.
-- Data an uninstall retained still counts; a completed purge ends it.
CREATE FUNCTION registry_provider_migrations(org text, wanted text, selected text)
RETURNS TABLE(plugin text, migration text) LANGUAGE sql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
    WITH known AS (
        SELECT a.plugin, a.candidate, a.architecture, 9223372036854775807::bigint AS generation
        FROM registry_active a WHERE a.organization=org
        UNION ALL
        SELECT h.plugin, h.candidate, h.architecture, i.organization_generation
        FROM registry_activation_history h JOIN registry_intent i USING (organization,request_id)
        WHERE h.organization=org AND NOT EXISTS (
            SELECT FROM registry_purge p JOIN registry_uninstall u ON u.organization=p.organization AND u.request_id=p.uninstall
            WHERE p.organization=org AND p.plugin=h.plugin AND p.completed_at IS NOT NULL
              AND u.generation>=i.organization_generation)
    )
    SELECT DISTINCT ON (k.plugin) k.plugin, declaration.value->>'migration'
    FROM known k JOIN registry_candidate c ON c.digest=k.candidate AND c.architecture=k.architecture
    CROSS JOIN LATERAL jsonb_array_elements(c.manifest->'capabilities'->'provided') offered(value)
    LEFT JOIN LATERAL jsonb_array_elements(c.manifest->'providerDeclarations') declaration(value)
        ON declaration.value->>'capability'=offered.value->>'id'
    WHERE CASE WHEN selected IS NULL THEN offered.value->>'id'=wanted
        ELSE k.plugin=selected AND wanted IN (offered.value->>'id',declaration.value->>'implements') END
    ORDER BY k.plugin, k.generation DESC
$$;
REVOKE ALL ON FUNCTION registry_provider_migrations(text,text,text) FROM PUBLIC,fp_registry_runtime;

-- What the approved package that owns WANTED offers under it. A reset binds this, now or once it serves.
CREATE FUNCTION registry_native_provider(org text, wanted text) RETURNS TABLE(version text, migration text)
LANGUAGE sql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT offered.value->>'version', declaration.value->>'migration'
    FROM registry_approval p JOIN registry_candidate c ON c.digest=p.candidate AND c.architecture=p.architecture
    CROSS JOIN LATERAL jsonb_array_elements(c.manifest->'capabilities'->'provided') offered(value)
    LEFT JOIN LATERAL jsonb_array_elements(c.manifest->'providerDeclarations') declaration(value)
        ON declaration.value->>'capability'=offered.value->>'id'
    WHERE p.organization=org AND offered.value->>'id'=wanted
$$;
REVOKE ALL ON FUNCTION registry_native_provider(text,text) FROM PUBLIC,fp_registry_runtime;

CREATE FUNCTION registry_browser_providers(org text, signing_issuer text, signing_key text, signing_pem text,
    deadline timestamptz) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    offers jsonb;
    managed text[];
BEGIN
    IF NOT registry_trust_admin_signer(org,signing_issuer,signing_key,signing_pem,deadline) THEN RETURN NULL; END IF;
    -- Capabilities with a provider declaration, and every selection even when its provider is gone.
    SELECT array_agg(DISTINCT capability) INTO managed FROM (
        SELECT capability FROM registry_provider_offers WHERE organization=org AND declaration IS NOT NULL
        UNION SELECT capability FROM registry_provider_selection WHERE organization=org) listed;
    SELECT coalesce(jsonb_agg(jsonb_build_object('capability',o.capability,'pluginId',o.plugin,'candidate',o.candidate,
            'name',o.name,'packageVersion',o.package_version,'version',o.version,'path',o.path,'native',o.native,
            'declaration',o.declaration,
            'configurable',EXISTS (SELECT FROM registry_browser_applications b
                WHERE b.organization=org AND b.plugin=o.plugin AND b.configuration),
            'test',(SELECT jsonb_build_object('code',t.code,
                    'testedAt',to_char(t.tested_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"'),
                    'current',t.candidate=o.candidate AND t.tested_at>clock_timestamp()-interval '1 hour')
                FROM registry_provider_test t
                WHERE t.organization=org AND t.capability=o.capability AND t.plugin=o.plugin)
        ) ORDER BY o.capability,o.native DESC,o.plugin),'[]'::jsonb) INTO offers
    FROM registry_provider_offers o WHERE o.organization=org AND o.capability=ANY(managed);
    RETURN jsonb_build_object(
        'revision',coalesce((SELECT revision FROM registry_provider_state WHERE organization=org),0),
        'capabilities',to_jsonb(coalesce(managed,'{}'::text[])),
        'offers',offers,
        'selections',registry_provider_selections(org),
        'natives',coalesce((SELECT jsonb_object_agg(wanted,n.version)
            FROM unnest(managed) wanted CROSS JOIN LATERAL registry_native_provider(org,wanted) n),'{}'::jsonb),
        'consumers',coalesce((SELECT jsonb_agg(jsonb_build_object('capability',consumed.value->>'id','pluginId',p.plugin,
                'name',c.manifest->>'name','range',consumed.value->>'range',
                'required',consumed.value->'optional' IS DISTINCT FROM 'true'::jsonb,
                'serving',EXISTS (SELECT FROM registry_serving_activation a WHERE a.organization=org AND a.plugin=p.plugin))
                ORDER BY p.plugin,consumed.value->>'id')
            FROM registry_approval p JOIN registry_candidate c ON c.digest=p.candidate AND c.architecture=p.architecture
            CROSS JOIN LATERAL jsonb_array_elements(c.manifest->'capabilities'->'consumed') consumed(value)
            WHERE p.organization=org AND consumed.value->>'id'=ANY(managed)),'[]'::jsonb),
        'history',coalesce((SELECT jsonb_agg(jsonb_build_object('operation',e.operation,'capability',e.capability,
                'pluginId',e.plugin,'previous',e.previous,'code',e.code,'actorId',e.actor,
                'occurredAt',to_char(e.occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"')) ORDER BY e.revision DESC)
            FROM (SELECT * FROM registry_provider_event WHERE organization=org ORDER BY revision DESC LIMIT 20) e),'[]'::jsonb));
END;
$$;

-- Takes the lock every approval and intent of ORG takes. The service then reads the providers, compares contract ranges
-- and calls registry_browser_change_provider in the same transaction, so no consumer can be approved in between.
CREATE FUNCTION registry_lock_providers(org text, signing_issuer text, signing_key text, signing_pem text,
    deadline timestamptz) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
    IF NOT registry_trust_admin_signer(org,signing_issuer,signing_key,signing_pem,deadline) THEN RETURN false; END IF;
    INSERT INTO registry_organization VALUES (org,0) ON CONFLICT DO NOTHING;
    PERFORM FROM registry_organization WHERE organization=org FOR UPDATE;
    RETURN true;
END;
$$;

-- change: {operation: test|select|reset, capability, and for test and select pluginId and candidate}. The Registry
-- service compares contract ranges under registry_lock_providers first. result_code is the outcome of the Gateway's
-- connection test.
CREATE FUNCTION registry_browser_change_provider(org text, actor_id uuid, request uuid, expected bigint, change jsonb,
    result_code text, signing_issuer text, signing_key text, signing_pem text, deadline timestamptz) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    operation text := change->>'operation';
    wanted text := change->>'capability';
    offer registry_provider_offers%ROWTYPE;
    previous text;
    previous_candidate text;
    replay jsonb;
    revised bigint;
BEGIN
    IF NOT registry_trust_admin_signer(org,signing_issuer,signing_key,signing_pem,deadline) THEN
        RETURN jsonb_build_object('code','ACCESS_DENIED');
    END IF;
    IF operation IS NULL OR operation NOT IN ('test','select','reset') OR wanted IS NULL THEN
        RETURN jsonb_build_object('code','INVALID_REQUEST');
    END IF;
    replay := registry_trust_admin_replay(org,request,actor_id,change);
    IF replay IS NOT NULL THEN RETURN replay; END IF;
    -- Already held after registry_lock_providers.
    INSERT INTO registry_organization VALUES (org,0) ON CONFLICT DO NOTHING;
    PERFORM FROM registry_organization WHERE organization=org FOR UPDATE;
    INSERT INTO registry_provider_state VALUES (org,0) ON CONFLICT DO NOTHING;
    PERFORM FROM registry_provider_state WHERE organization=org AND revision=expected FOR UPDATE;
    IF NOT FOUND THEN RETURN jsonb_build_object('code','STALE_GENERATION'); END IF;
    SELECT plugin,candidate INTO previous,previous_candidate FROM registry_provider_selection WHERE organization=org AND capability=wanted;
    IF operation<>'reset' THEN
        SELECT * INTO offer FROM registry_provider_offers o WHERE o.organization=org AND o.capability=wanted
            AND o.plugin=change->>'pluginId' AND o.candidate=change->>'candidate' LIMIT 1;
        IF NOT FOUND THEN RETURN jsonb_build_object('code','PROVIDER_UNAVAILABLE'); END IF;
    END IF;
    IF operation='test' THEN
        INSERT INTO registry_provider_test (organization,capability,plugin,candidate,code,actor)
            VALUES (org,wanted,offer.plugin,offer.candidate,result_code,actor_id)
            ON CONFLICT (organization,capability,plugin) DO UPDATE SET candidate=excluded.candidate,
                code=excluded.code,actor=excluded.actor,tested_at=clock_timestamp();
    ELSE
        IF operation='reset' AND previous IS NULL OR operation='select'
            AND (previous=offer.plugin AND previous_candidate=offer.candidate OR previous IS NULL AND offer.native) THEN
            RETURN jsonb_build_object('code','PROVIDER_UNCHANGED');
        END IF;
        -- A required consumer keeps the provider pinned at its activation.
        IF EXISTS (SELECT FROM registry_approval p
            JOIN registry_candidate c ON c.digest=p.candidate AND c.architecture=p.architecture
            CROSS JOIN LATERAL jsonb_array_elements(c.manifest->'capabilities'->'consumed') consumed(value)
            WHERE p.organization=org AND consumed.value->>'id'=wanted
              AND consumed.value->'optional' IS DISTINCT FROM 'true'::jsonb) THEN
            RETURN jsonb_build_object('code','PROVIDER_IN_USE');
        END IF;
        -- No data moves with a selection, so every provider involved must hold configuration only.
        IF EXISTS (SELECT FROM registry_provider_migrations(org,wanted,previous) m
                WHERE m.migration IS DISTINCT FROM 'configuration-only')
            OR operation='select' AND offer.declaration->>'migration' IS DISTINCT FROM 'configuration-only'
            OR operation='reset' AND EXISTS (SELECT FROM registry_native_provider(org,wanted) n
                WHERE n.migration IS DISTINCT FROM 'configuration-only') THEN
            RETURN jsonb_build_object('code','STATEFUL_MIGRATION_REQUIRED');
        END IF;
        IF operation='select' THEN
            IF NOT coalesce(offer.declaration->'scopes' ? 'organization',false) THEN
                RETURN jsonb_build_object('code','SCOPE_UNSUPPORTED');
            END IF;
            IF NOT EXISTS (SELECT FROM registry_provider_test t WHERE t.organization=org AND t.capability=wanted
                AND t.plugin=offer.plugin AND t.candidate=offer.candidate AND t.code IS NULL
                AND t.tested_at>clock_timestamp()-interval '1 hour') THEN
                RETURN jsonb_build_object('code','TEST_REQUIRED');
            END IF;
        END IF;
        IF operation='reset' OR offer.native THEN
            DELETE FROM registry_provider_selection WHERE organization=org AND capability=wanted;
        ELSE
            INSERT INTO registry_provider_selection (organization,capability,plugin,candidate,actor)
                VALUES (org,wanted,offer.plugin,offer.candidate,actor_id)
                ON CONFLICT (organization,capability) DO UPDATE SET plugin=excluded.plugin,
                    candidate=excluded.candidate,actor=excluded.actor,selected_at=clock_timestamp();
        END IF;
    END IF;
    UPDATE registry_provider_state SET revision=revision+1 WHERE organization=org RETURNING revision INTO revised;
    INSERT INTO registry_provider_event (organization,revision,operation,capability,plugin,candidate,previous,code,actor)
        VALUES (org,revised,operation,wanted,offer.plugin,offer.candidate,previous,result_code,actor_id);
    INSERT INTO registry_journal(operator,action,subject) VALUES (actor_id::text,'provider-'||operation,
        concat_ws(' ',org,wanted,offer.plugin,offer.candidate,result_code));
    INSERT INTO registry_audit_outbox(organization,actor,action,target,request_id)
        VALUES (org,actor_id,'fp.registry.provider.'||CASE WHEN operation<>'test' THEN operation
            WHEN result_code IS NULL THEN 'testpassed' ELSE 'testfailed' END,coalesce(offer.plugin,wanted),request);
    INSERT INTO registry_trust_admin_receipt VALUES (org,request,actor_id,change,revised);
    RETURN jsonb_build_object('revision',revised);
END;
$$;

REVOKE ALL ON FUNCTION registry_provider_selections(text),
    registry_lock_providers(text,text,text,text,timestamptz),
    registry_browser_providers(text,text,text,text,timestamptz),
    registry_browser_change_provider(text,uuid,uuid,bigint,jsonb,text,text,text,text,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION registry_provider_selections(text),
    registry_lock_providers(text,text,text,text,timestamptz),
    registry_browser_providers(text,text,text,text,timestamptz),
    registry_browser_change_provider(text,uuid,uuid,bigint,jsonb,text,text,text,text,timestamptz) TO fp_registry_runtime;
