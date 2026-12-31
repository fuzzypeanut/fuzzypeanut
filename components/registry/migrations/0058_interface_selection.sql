-- PRD 0103 with PRD 0100: an administrator selects the application that serves an interface of the platform for the uses with
-- one provider. Such an application has no provider declaration. Without a selection these uses have no provider, also if
-- only one application offers the interface.
--
-- A selection by a declaration names one tested release, as in 0042. A selection for an interface belongs to the
-- INSTALLATION and the PUBLISHER of the application. It follows an update or a rollback to a release that offers the same
-- MAJOR version, because the Registry has compared the contract file. It ends with the uninstallation, as a grant does (0050).
ALTER TABLE registry_provider_selection RENAME TO registry_provider_choice;
ALTER TABLE registry_provider_choice ADD COLUMN installation bigint, ADD COLUMN major integer, ADD COLUMN publisher text,
    ADD CONSTRAINT registry_provider_choice_kind CHECK (CASE WHEN starts_with(capability,'fp.')
        THEN num_nulls(installation,major,publisher)=0 ELSE num_nonnulls(installation,major,publisher)=0 END);

-- What is selected now, under the name that every reader already uses, so that all of them give the same answer. CANDIDATE is
-- the release that may serve: the one that runs, if the selection follows it, and otherwise the one that was selected.
CREATE VIEW registry_provider_selection AS
SELECT c.organization, c.capability, c.plugin, coalesce(serving.candidate,c.candidate) AS candidate, c.actor, c.selected_at,
       c.candidate AS tested
FROM registry_provider_choice c
LEFT JOIN LATERAL (
    SELECT a.candidate FROM registry_serving_activation a
    JOIN registry_candidate package ON package.digest=a.candidate AND package.architecture=a.architecture
    WHERE c.installation IS NOT NULL AND a.organization=c.organization AND a.plugin=c.plugin
      AND package.manifest->>'publisher'=c.publisher AND EXISTS (
        SELECT FROM jsonb_array_elements(package.manifest->'capabilities'->'provided') offered(value)
        WHERE offered.value->>'interface'=c.capability AND split_part(offered.value->>'version','.',1)=c.major::text)
    LIMIT 1
) serving ON true
WHERE c.installation IS NULL OR c.installation=registry_installation(c.organization,c.plugin);
REVOKE ALL ON registry_provider_selection FROM PUBLIC,fp_registry_runtime;
-- A view calls a function with the rights of its reader, and 0055 took the rights of the owner from this one.
ALTER FUNCTION registry_installation(text,text) SECURITY DEFINER;
GRANT EXECUTE ON FUNCTION registry_installation(text,text) TO fp_registry_runtime;

-- Another publisher ends the selection for good, also when a rollback brings the first one back.
CREATE FUNCTION registry_end_provider_choice() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
    DELETE FROM registry_provider_choice c USING registry_candidate package
        WHERE c.organization=NEW.organization AND c.plugin=NEW.plugin AND c.publisher IS NOT NULL
          AND package.digest=NEW.candidate AND package.architecture=NEW.architecture
          AND package.manifest->>'publisher' IS DISTINCT FROM c.publisher;
    RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION registry_end_provider_choice() FROM PUBLIC,fp_registry_runtime;
CREATE TRIGGER registry_end_provider_choice AFTER INSERT OR UPDATE ON registry_active
    FOR EACH ROW EXECUTE FUNCTION registry_end_provider_choice();

-- As in 0042. The old view would still read the table.
CREATE OR REPLACE VIEW registry_bound_offers AS
SELECT o.* FROM registry_provider_offers o
LEFT JOIN registry_provider_selection s ON s.organization=o.organization AND s.capability=o.capability
WHERE CASE WHEN s.plugin IS NULL THEN o.native ELSE s.plugin=o.plugin AND s.candidate=o.candidate END;

-- What an administrator can select. An interface comes only from an application.
CREATE VIEW registry_selectable_offers AS
SELECT o.* FROM registry_provider_offers o
WHERE NOT starts_with(o.capability,'fp.') OR o.published AND EXISTS (SELECT FROM registry_candidate package
    WHERE package.digest=o.candidate AND package.architecture=o.architecture AND package.manifest->>'category'='application');
REVOKE ALL ON registry_selectable_offers FROM PUBLIC,fp_registry_runtime;

-- As in 0042, and for the page: the name, whether the plugin runs, and the version that was tested.
CREATE OR REPLACE FUNCTION registry_provider_selections(org text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT coalesce(jsonb_object_agg(s.capability,jsonb_build_object('pluginId',s.plugin,'candidate',s.candidate,
        'name',package.name,'testedVersion',package.version,
        'serving',EXISTS (SELECT FROM registry_serving_activation a WHERE a.organization=org AND a.plugin=s.plugin))),'{}'::jsonb)
    FROM registry_provider_selection s LEFT JOIN LATERAL (
        SELECT manifest->>'name' AS name, manifest->>'version' AS version FROM registry_candidate WHERE digest=s.tested LIMIT 1
    ) package ON true WHERE s.organization=org
$$;

-- As in 0050.
CREATE OR REPLACE FUNCTION registry_browser_providers(org text, signing_issuer text, signing_key text, signing_pem text,
    deadline timestamptz) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    offers jsonb;
    managed text[];
BEGIN
    IF NOT registry_trust_admin_signer(org,signing_issuer,signing_key,signing_pem,deadline) THEN RETURN NULL; END IF;
    -- Capabilities with a provider declaration, interfaces that an approved plugin uses with one provider, and every
    -- selection even when its provider is gone.
    SELECT array_agg(DISTINCT capability) INTO managed FROM (
        SELECT capability FROM registry_provider_offers WHERE organization=org AND declaration IS NOT NULL
        UNION SELECT o.capability FROM registry_selectable_offers o JOIN registry_approval p ON p.organization=org
            JOIN registry_candidate c ON c.digest=p.candidate AND c.architecture=p.architecture
            CROSS JOIN LATERAL jsonb_array_elements(c.manifest->'capabilities'->'consumed') consumed(value)
            WHERE o.organization=org AND o.published AND consumed.value->>'id'=o.capability
              AND consumed.value->>'providers'='one'
        UNION SELECT capability FROM registry_provider_selection WHERE organization=org) listed;
    SELECT coalesce(jsonb_agg(jsonb_build_object('capability',o.capability,'pluginId',o.plugin,'candidate',o.candidate,
            'name',o.name,'packageVersion',o.package_version,'version',o.version,'path',o.path,'native',o.native,
            'declaration',o.declaration,
            'configurable',EXISTS (SELECT FROM registry_browser_settings b
                WHERE b.organization=org AND b.plugin=o.plugin
                  AND jsonb_path_exists(b.declarations,'$[*].levels[*] ? (@ == "server" || @ == "organization")')),
            'test',(SELECT jsonb_build_object('code',t.code,
                    'testedAt',to_char(t.tested_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"'),
                    'current',t.candidate=o.candidate AND t.tested_at>clock_timestamp()-interval '1 hour')
                FROM registry_provider_test t
                WHERE t.organization=org AND t.capability=o.capability AND t.plugin=o.plugin)
        ) ORDER BY o.capability,o.native DESC,o.plugin),'[]'::jsonb) INTO offers
    FROM registry_selectable_offers o WHERE o.organization=org AND o.capability=ANY(managed);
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
            WHERE p.organization=org AND consumed.value->>'id'=ANY(managed)
              AND consumed.value->>'providers' IS DISTINCT FROM 'many'),'[]'::jsonb),
        'history',coalesce((SELECT jsonb_agg(jsonb_build_object('operation',e.operation,'capability',e.capability,
                'pluginId',e.plugin,'previous',e.previous,'code',e.code,'actorId',e.actor,
                'occurredAt',to_char(e.occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"')) ORDER BY e.revision DESC)
            FROM (SELECT * FROM registry_provider_event WHERE organization=org ORDER BY revision DESC LIMIT 20) e),'[]'::jsonb));
END;
$$;

-- As in 0044.
CREATE OR REPLACE FUNCTION registry_browser_change_provider(org text, actor_id uuid, request uuid, expected bigint, change jsonb,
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
    -- Only an offer with a checked contract file stands under an ID below fp. (0050).
    interface boolean := starts_with(wanted,'fp.');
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
        SELECT * INTO offer FROM registry_selectable_offers o WHERE o.organization=org AND o.capability=wanted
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
        -- No data moves with a selection, so every provider involved must hold configuration only. An application that
        -- offers an interface keeps its data for itself, and another one starts with its own.
        IF NOT interface AND (EXISTS (SELECT FROM registry_provider_migrations(org,wanted,previous) m
                WHERE m.migration IS DISTINCT FROM 'configuration-only')
            OR operation='select' AND offer.declaration->>'migration' IS DISTINCT FROM 'configuration-only'
            OR operation='reset' AND EXISTS (SELECT FROM registry_native_provider(org,wanted) n
                WHERE n.migration IS DISTINCT FROM 'configuration-only')) THEN
            RETURN jsonb_build_object('code','STATEFUL_MIGRATION_REQUIRED');
        END IF;
        IF operation='select' THEN
            IF NOT interface AND NOT coalesce(offer.declaration->'scopes' ? 'organization',false) THEN
                RETURN jsonb_build_object('code','SCOPE_UNSUPPORTED');
            END IF;
            IF NOT EXISTS (SELECT FROM registry_provider_test t WHERE t.organization=org AND t.capability=wanted
                AND t.plugin=offer.plugin AND t.candidate=offer.candidate AND t.code IS NULL
                AND t.tested_at>clock_timestamp()-interval '1 hour') THEN
                RETURN jsonb_build_object('code','TEST_REQUIRED');
            END IF;
        END IF;
        IF operation='reset' OR offer.native THEN
            DELETE FROM registry_provider_choice WHERE organization=org AND capability=wanted;
        ELSE
            INSERT INTO registry_provider_choice (organization,capability,plugin,candidate,actor,installation,major,publisher)
                VALUES (org,wanted,offer.plugin,offer.candidate,actor_id,
                    CASE WHEN interface THEN registry_installation(org,offer.plugin) END,
                    CASE WHEN interface THEN split_part(offer.version,'.',1)::integer END,
                    CASE WHEN interface THEN (SELECT manifest->>'publisher' FROM registry_candidate
                        WHERE digest=offer.candidate AND architecture=offer.architecture) END)
                ON CONFLICT (organization,capability) DO UPDATE SET plugin=excluded.plugin,
                    candidate=excluded.candidate,actor=excluded.actor,selected_at=clock_timestamp(),
                    installation=excluded.installation,major=excluded.major,publisher=excluded.publisher;
        END IF;
    END IF;
    UPDATE registry_provider_state SET revision=revision+1 WHERE organization=org RETURNING revision INTO revised;
    INSERT INTO registry_provider_event (organization,revision,operation,capability,plugin,candidate,previous,code,actor)
        VALUES (org,revised,operation,wanted,offer.plugin,offer.candidate,previous,result_code,actor_id);
    INSERT INTO registry_journal(operator,action,subject) VALUES (actor_id::text,'provider-'||operation,
        concat_ws(' ',org,wanted,offer.plugin,offer.candidate,result_code));
    INSERT INTO registry_audit_outbox(organization,actor,action,target,request_id)
        SELECT org,actor_id,'fp.registry.provider.'||CASE WHEN operation<>'test' THEN operation
            WHEN result_code IS NULL THEN 'testpassed' ELSE 'testfailed' END,named,request
        FROM unnest(CASE WHEN operation='reset' THEN ARRAY[wanted]
            WHEN char_length(wanted||':'||offer.plugin)<=128 THEN ARRAY[wanted||':'||offer.plugin]
            ELSE ARRAY[wanted,offer.plugin] END) named;
    INSERT INTO registry_trust_admin_receipt VALUES (org,request,actor_id,change,revised);
    RETURN jsonb_build_object('revision',revised);
END;
$$;
