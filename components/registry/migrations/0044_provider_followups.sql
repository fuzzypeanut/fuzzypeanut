-- PRD 0054, follow-up to 0042. 0043 belongs to PRD 0095.

-- As in 0042. The Audit target of a test or a selection is CAPABILITY:PLUGIN. Audit accepts 128 characters; a longer
-- pair becomes two events with the same request ID, one for each name.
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
        SELECT org,actor_id,'fp.registry.provider.'||CASE WHEN operation<>'test' THEN operation
            WHEN result_code IS NULL THEN 'testpassed' ELSE 'testfailed' END,named,request
        FROM unnest(CASE WHEN operation='reset' THEN ARRAY[wanted]
            WHEN char_length(wanted||':'||offer.plugin)<=128 THEN ARRAY[wanted||':'||offer.plugin]
            ELSE ARRAY[wanted,offer.plugin] END) named;
    INSERT INTO registry_trust_admin_receipt VALUES (org,request,actor_id,change,revised);
    RETURN jsonb_build_object('revision',revised);
END;
$$;

-- As in 0039, for the device protocols (handoff 1.14), but an administrator's selection decides here as it does for
-- registry_bound_offers. OWNER is the application that owns CAPABILITY by its signed manifest. A provider selected for a
-- capability of which the Registry knows no such application does not answer.
CREATE OR REPLACE VIEW registry_capability_providers AS
SELECT o.organization, o.plugin, o.candidate, o.capability, o.version, o.path, owner.plugin AS owner
FROM registry_bound_offers o
JOIN LATERAL (
    SELECT DISTINCT package.plugin FROM registry_candidate package
    WHERE package.manifest->>'category'='application' AND CASE WHEN o.native
        THEN package.digest=o.candidate AND package.architecture=o.architecture
        ELSE starts_with(o.capability,package.plugin||'.')
            AND package.manifest->'capabilities'->'provided' @> jsonb_build_array(jsonb_build_object('id',o.capability)) END
) owner ON true;
