-- An approval holds its permissions in the order the administrator's command named them, the intent holds them sorted.
-- Activation compared the two lists with their order, so an application with several permissions stayed refused after it
-- was enabled, upgraded or rolled back in the Administrative Shell. The order now means nothing. Applications that were
-- refused for it activate without another approval.

-- Whether both lists name the same permissions, each equally often.
CREATE FUNCTION registry_same_permissions(approved jsonb, requested jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path=pg_catalog,pg_temp AS $$
    SELECT approved=requested
        OR (jsonb_typeof(approved)='array' AND jsonb_typeof(requested)='array'
            AND (SELECT jsonb_agg(item ORDER BY item) FROM jsonb_array_elements(approved) item)
              = (SELECT jsonb_agg(item ORDER BY item) FROM jsonb_array_elements(requested) item))
$$;
REVOKE ALL ON FUNCTION registry_same_permissions(jsonb,jsonb) FROM PUBLIC;
-- The runtime role reads the view below, and a view calls its functions as the role that reads it.
GRANT EXECUTE ON FUNCTION registry_same_permissions(jsonb,jsonb) TO fp_registry_runtime;

-- As in 0011 but for the comparison of the permissions.
CREATE OR REPLACE VIEW registry_eligible_activation AS
SELECT a.organization, a.plugin, a.candidate, a.architecture
FROM registry_active a
JOIN registry_runtime_activation r USING (organization, plugin)
JOIN registry_intent i ON i.organization=r.organization AND i.request_id=r.request_id
JOIN registry_approval p ON p.organization=a.organization AND p.plugin=a.plugin
JOIN registry_controller_key k ON k.organization=r.organization AND k.issuer=r.activator AND k.key_id=r.key_id
JOIN registry_execution_observation e
    ON e.organization=r.organization AND e.request_id=r.request_id AND e.target=r.target
CROSS JOIN registry_authority t
WHERE e.state='running' AND k.allow_activation AND NOT k.withdrawn AND a.candidate=p.candidate AND a.architecture=p.architecture
  AND i.candidate=a.candidate AND i.architecture=a.architecture AND registry_same_permissions(p.grants,i.snapshot->'grants')
  AND p.trust_generation=t.generation AND i.trust_generation=t.generation
  AND NOT EXISTS (SELECT 1 FROM registry_release_transition x
      WHERE x.organization=a.organization AND x.plugin=a.plugin)
  AND NOT pg_is_in_recovery();

-- As in 0011 but for the comparison of the permissions.
CREATE OR REPLACE FUNCTION registry_activate_runtime(
    org text, operation text, fence text, adapter text,
    signer text, kid text, verified_key text, expires_at bigint
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    trust_revision bigint;
    org_revision bigint;
    pending public.registry_intent%ROWTYPE;
    previous_request text;
    previous_target text;
    previous_activator text;
    previous_key text;
BEGIN
    IF adapter NOT IN ('compose','kubernetes') OR pg_catalog.pg_is_in_recovery() THEN
        RETURN false;
    END IF;
    SELECT generation INTO trust_revision
        FROM public.registry_authority WHERE singleton FOR SHARE;
    SELECT generation INTO org_revision
        FROM public.registry_organization WHERE organization=org FOR UPDATE;
    PERFORM 1 FROM public.registry_controller_key
        WHERE issuer=signer AND organization=org AND key_id=kid
          AND public_key=verified_key AND NOT withdrawn AND allow_activation FOR SHARE;
    IF NOT FOUND OR extract(epoch FROM clock_timestamp()) >= expires_at THEN
        RETURN false;
    END IF;

    SELECT i.* INTO pending
        FROM public.registry_intent i
        JOIN public.registry_execution_fence f USING (organization, request_id)
        WHERE i.organization=org AND i.request_id=operation AND f.nonce::text=fence
          AND i.organization_generation=org_revision AND i.trust_generation=trust_revision;
    IF NOT FOUND OR NOT EXISTS (
        SELECT 1 FROM jsonb_object_keys(pending.snapshot->'workloads')
    ) THEN
        RETURN false;
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM public.registry_execution_observation
        WHERE organization=org AND request_id=operation AND target=adapter AND state='running'
    ) OR NOT EXISTS (
        SELECT 1 FROM public.registry_approval p
        WHERE p.organization=org AND p.plugin=pending.plugin
          AND p.candidate=pending.candidate AND p.architecture=pending.architecture
          AND p.trust_generation=trust_revision AND public.registry_same_permissions(p.grants,pending.snapshot->'grants')
    ) OR EXISTS (
        SELECT 1 FROM jsonb_each(pending.snapshot->'bindings') binding
        WHERE NOT EXISTS (
            SELECT 1 FROM public.registry_eligible_activation e
            WHERE e.organization=org AND e.architecture=pending.architecture
              AND e.plugin=binding.value->>'plugin' AND e.candidate=binding.value->>'candidate'
        )
    ) THEN
        RETURN false;
    END IF;

    SELECT request_id,target,activator,key_id INTO previous_request,previous_target,previous_activator,previous_key
        FROM public.registry_runtime_activation
        WHERE organization=org AND plugin=pending.plugin;
    IF FOUND THEN
        IF previous_request=operation THEN
            RETURN previous_target=adapter AND previous_activator=signer AND previous_key=kid;
        END IF;
        IF NOT EXISTS (
            SELECT 1 FROM public.registry_release_transition WHERE organization=org AND plugin=pending.plugin
        ) OR NOT EXISTS (
            SELECT 1 FROM public.registry_execution_observation
            WHERE organization=org AND request_id=previous_request AND target=previous_target AND state='cleaned'
        ) THEN
            RETURN false;
        END IF;
    END IF;

    IF EXISTS (
        SELECT 1 FROM public.registry_execution_observation e
        JOIN public.registry_intent i USING (organization,request_id)
        WHERE e.organization=org AND i.plugin=pending.plugin
          AND e.request_id<>operation AND e.state<>'cleaned'
    ) THEN
        RETURN false;
    END IF;

    IF extract(epoch FROM clock_timestamp()) >= expires_at THEN
        RETURN false;
    END IF;
    IF previous_request IS NOT NULL THEN
        DELETE FROM public.registry_active WHERE organization=org AND plugin=pending.plugin;
    END IF;
    INSERT INTO public.registry_active (organization,plugin,candidate,architecture)
        VALUES (org,pending.plugin,pending.candidate,pending.architecture) ON CONFLICT DO NOTHING;
    IF NOT FOUND THEN
        RETURN false;
    END IF;
    INSERT INTO public.registry_runtime_activation (organization,plugin,request_id,target,activator,key_id)
        VALUES (org,pending.plugin,operation,adapter,signer,kid);
    INSERT INTO public.registry_activation_history (organization,plugin,candidate,architecture,request_id)
        VALUES (org,pending.plugin,pending.candidate,pending.architecture,operation);
    INSERT INTO public.registry_journal (operator,action,subject)
        VALUES (signer,'activate-execution',org || '/' || operation || '/' || adapter);
    RETURN true;
END;
$$;
