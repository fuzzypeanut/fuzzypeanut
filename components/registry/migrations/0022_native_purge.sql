ALTER TABLE registry_purge ADD COLUMN browser_actor uuid;

CREATE FUNCTION registry_purge_plan(org text, request text, actor uuid, operation text, input jsonb,
    deadline timestamptz)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    revision bigint;
    prior registry_purge%ROWTYPE;
    purge_document jsonb;
    plugin_id text := input->>'plugin';
    uninstall_id text := input->>'uninstall';
    retained_scope text := input->>'scope';
    owner_key text;
    attribution text := coalesce(actor::text,session_user);
BEGIN
    IF operation='list' THEN
        RETURN jsonb_build_object('generation',coalesce((SELECT generation FROM registry_organization WHERE organization=org),0),
            'scopes',coalesce((SELECT jsonb_agg(jsonb_build_object('plugin',u.plugin,'uninstall',u.request_id,'scope',o.scope_id)
                ORDER BY u.plugin,u.request_id,o.scope_id)
                FROM registry_uninstall u JOIN registry_purge_owner o USING (organization,plugin)
                JOIN registry_organization g USING (organization)
                WHERE u.organization=org AND u.generation=g.generation AND u.completed_at IS NOT NULL
                AND NOT EXISTS (SELECT FROM registry_approval a WHERE a.organization=org AND a.plugin=u.plugin)
                AND NOT EXISTS (SELECT FROM registry_purge p WHERE p.organization=org AND p.plugin=u.plugin
                    AND p.confirmed_at IS NOT NULL AND (p.completed_at IS NULL OR p.plan->>'scope'=o.scope_id))), '[]'::jsonb),
            'requests',coalesce((SELECT jsonb_agg(jsonb_build_object('plugin',p.plugin,'scope',p.plan->>'scope',
                'state',CASE WHEN p.completed_at IS NOT NULL THEN 'purged' ELSE 'confirmed' END))
                FROM registry_purge p WHERE p.organization=org AND p.confirmed_at IS NOT NULL),'[]'::jsonb));
    END IF;

    PERFORM 1 FROM registry_authority WHERE singleton FOR UPDATE;
    SELECT generation INTO revision FROM registry_organization WHERE organization=org FOR UPDATE;
    IF deadline IS NOT NULL AND deadline<=clock_timestamp() THEN RETURN jsonb_build_object('code','ACCESS_DENIED'); END IF;
    IF actor IS NOT NULL AND revision IS DISTINCT FROM (input->>'generation')::bigint THEN
        RETURN jsonb_build_object('code','PURGE_STALE_UNINSTALL');
    END IF;
    IF operation='confirm' THEN
        SELECT * INTO prior FROM registry_purge WHERE organization=org AND request_id=request;
        IF NOT FOUND OR (actor IS NOT NULL AND prior.browser_actor IS DISTINCT FROM actor) THEN
            RETURN jsonb_build_object('code','PURGE_UNKNOWN');
        END IF;
        purge_document := prior.plan;
        IF prior.confirmed_at IS NOT NULL OR extract(epoch FROM clock_timestamp())::bigint >= (purge_document->>'confirmationExpires')::bigint
            OR (purge_document->>'generation')::bigint IS DISTINCT FROM revision
            OR purge_document IS DISTINCT FROM input->'plan' OR prior.confirmation_hash IS DISTINCT FROM input->>'confirmationHash' THEN
            RETURN jsonb_build_object('code','PURGE_CONFIRMATION_DENIED');
        END IF;
        plugin_id := prior.plugin;
        uninstall_id := prior.uninstall;
    END IF;
    IF NOT EXISTS (SELECT FROM registry_uninstall u WHERE u.organization=org AND u.plugin=plugin_id
        AND u.request_id=uninstall_id AND u.completed_at IS NOT NULL AND u.generation=revision)
        OR EXISTS (SELECT FROM registry_approval a WHERE a.organization=org AND a.plugin=plugin_id) THEN
        RETURN jsonb_build_object('code','PURGE_STALE_UNINSTALL');
    END IF;

    IF operation='prepare' THEN
        SELECT o.public_key INTO owner_key FROM registry_purge_owner o
            WHERE o.organization=org AND o.plugin=plugin_id AND o.scope_id=retained_scope;
        IF NOT FOUND THEN RETURN jsonb_build_object('code','PURGE_OWNER_UNKNOWN'); END IF;
        IF actor IS NOT NULL AND EXISTS (SELECT FROM registry_purge p WHERE p.organization=org AND p.plugin=plugin_id
            AND p.confirmed_at IS NOT NULL AND (p.completed_at IS NULL OR p.plan->>'scope'=retained_scope)) THEN
            RETURN jsonb_build_object('code','PURGE_PENDING');
        END IF;
        purge_document := jsonb_build_object('contract','fp.retained-purge.v1','organization',org,'plugin',plugin_id,
            'scope',retained_scope,'uninstall',uninstall_id,'request',request,'generation',revision,
            'ownerKey',owner_key,'confirmationExpires',extract(epoch FROM clock_timestamp())::bigint+600,
            'nonce',input->>'nonce');
        INSERT INTO registry_purge(organization,request_id,plugin,uninstall,plan,confirmation_hash,browser_actor)
            VALUES(org,request,plugin_id,uninstall_id,purge_document,input->>'confirmationHash',actor) ON CONFLICT DO NOTHING;
        IF NOT FOUND THEN RETURN jsonb_build_object('code','PURGE_REQUEST_EXISTS'); END IF;
        INSERT INTO registry_journal(operator,action,subject)
            VALUES(attribution,'purge-prepared',org||'/'||plugin_id||'/'||request);
        RETURN jsonb_build_object('plan',purge_document);
    ELSIF operation='confirm' THEN
        UPDATE registry_purge SET confirmed_at=clock_timestamp() WHERE organization=org AND request_id=request
            AND NOT EXISTS (SELECT FROM registry_purge p WHERE p.organization=org AND p.plugin=plugin_id
                AND p.confirmed_at IS NOT NULL AND (p.completed_at IS NULL
                    OR (actor IS NOT NULL AND p.plan->>'scope'=purge_document->>'scope')));
        IF NOT FOUND THEN RETURN jsonb_build_object('code','PURGE_PENDING'); END IF;
        INSERT INTO registry_journal(operator,action,subject)
            VALUES(attribution,'purge-confirmed',org||'/'||plugin_id||'/'||request);
        RETURN jsonb_build_object('state','confirmed','plan',purge_document);
    END IF;
    RETURN jsonb_build_object('code','INVALID_PURGE_REQUEST');
END;
$$;
REVOKE ALL ON FUNCTION registry_purge_plan(text,text,uuid,text,jsonb,timestamptz) FROM PUBLIC,fp_registry_runtime;

CREATE FUNCTION registry_browser_purge(org text, request text, actor uuid, operation text, input jsonb,
    signing_issuer text, signing_key text, signing_pem text, deadline timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
    PERFORM 1 FROM registry_controller_key WHERE organization=org AND issuer=signing_issuer AND key_id=signing_key
        AND public_key=signing_pem AND allow_catalog_admin AND NOT withdrawn FOR SHARE;
    IF NOT FOUND OR pg_is_in_recovery() OR deadline<=clock_timestamp() OR actor IS NULL
        OR operation NOT IN ('list','prepare','confirm') THEN
        RETURN jsonb_build_object('code','ACCESS_DENIED');
    END IF;
    RETURN registry_purge_plan(org,request,actor,operation,input,deadline);
END;
$$;
REVOKE ALL ON FUNCTION registry_browser_purge(text,text,uuid,text,jsonb,text,text,text,timestamptz) FROM PUBLIC,fp_registry_runtime;
GRANT EXECUTE ON FUNCTION registry_browser_purge(text,text,uuid,text,jsonb,text,text,text,timestamptz) TO fp_registry_runtime;
