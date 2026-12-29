-- PRD 0098: a workload that the deployment controller enrolled may ask which members may still use its own application.
-- The controller's request is unchanged. Keys that it admitted before receive the scope here, without a new enrollment.
ALTER TABLE workload_key_state DROP CONSTRAINT workload_key_state_controller_shape;
UPDATE workload_key_state SET scopes=ARRAY['authorization:sharing-directory','authorization:application-access']::text[]
    WHERE admitted_via='controller';
ALTER TABLE workload_key_state ADD CONSTRAINT workload_key_state_controller_shape CHECK (admitted_via = 'operator' OR (
    issuer ~ '^fp\.workload\.[0-9a-f]{64}$'
    AND scopes = ARRAY['authorization:sharing-directory','authorization:application-access']::text[]
    AND organization_id ~ '^[A-Za-z0-9._:-]{1,128}$' AND plugin_id ~ '^[A-Za-z0-9._:-]{1,128}$'));

CREATE OR REPLACE FUNCTION admit_controller_workload_key(p_issuer text, p_key text, p_scope text, p_organization text,
    p_plugin text, p_actor text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    existing workload_key_state%ROWTYPE;
BEGIN
    IF p_issuer !~ '^fp\.workload\.[0-9a-f]{64}$' OR p_scope <> 'authorization:sharing-directory'
        OR p_key !~ '^-----BEGINPUBLICKEY-----[A-Za-z0-9+/=]{60}-----ENDPUBLICKEY-----$'
        OR p_organization !~ '^[A-Za-z0-9._:-]{1,128}$' OR p_plugin !~ '^[A-Za-z0-9._:-]{1,128}$'
        OR p_actor !~ '^[A-Za-z0-9._:-]{1,128}$' THEN
        RETURN 'INVALID';
    END IF;
    SELECT * INTO existing FROM workload_key_state WHERE issuer=p_issuer AND public_key=p_key FOR UPDATE;
    IF FOUND THEN
        IF existing.withdrawn_at IS NOT NULL THEN RETURN 'WITHDRAWN'; END IF;
        IF existing.admitted_via <> 'controller' THEN RETURN 'OPERATOR_OWNED'; END IF;
        IF existing.organization_id <> p_organization OR existing.plugin_id <> p_plugin THEN RETURN 'INVALID'; END IF;
        RETURN 'ADMITTED';
    END IF;
    INSERT INTO workload_key_state (issuer,public_key,admitted_at,admitted_by,admitted_via,scopes,organization_id,
        plugin_id)
        VALUES (p_issuer,p_key,clock_timestamp(),p_actor,'controller',
            ARRAY[p_scope,'authorization:application-access'],p_organization,p_plugin);
    RETURN 'ADMITTED';
END $$;
