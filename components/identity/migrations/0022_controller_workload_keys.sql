-- Workload readiness keys admitted by the deployment controller (PRD 0031 Q1). Operator-provisioned admission rows
-- keep the bundle-plus-row rule. A controller row is the whole trust record for one fp.workload.* issuer: it carries
-- the key and its scopes, and the runtime may only admit or withdraw such rows through the functions below, which
-- accept nothing but the fp.workload.<64 hex> pattern and the readiness scope. Withdrawal keeps the tombstone.
ALTER TABLE workload_key_state
    ADD COLUMN admitted_via varchar(16) NOT NULL DEFAULT 'operator'
        CHECK (admitted_via IN ('operator','controller')),
    ADD COLUMN scopes text[],
    ADD CONSTRAINT workload_key_state_controller_shape CHECK (admitted_via = 'operator' OR (
        issuer ~ '^fp\.workload\.[0-9a-f]{64}$' AND scopes = ARRAY['identity:workload-readiness']::text[]));
CREATE INDEX workload_key_state_controller ON workload_key_state(issuer)
    WHERE admitted_via = 'controller' AND withdrawn_at IS NULL;

CREATE FUNCTION admit_controller_workload_key(p_issuer text, p_key text, p_scope text, p_actor text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    existing workload_key_state%ROWTYPE;
BEGIN
    IF p_issuer !~ '^fp\.workload\.[0-9a-f]{64}$' OR p_scope <> 'identity:workload-readiness'
        OR p_key !~ '^-----BEGINPUBLICKEY-----[A-Za-z0-9+/=]{60}-----ENDPUBLICKEY-----$'
        OR p_actor !~ '^[A-Za-z0-9._:-]{1,128}$' THEN
        RETURN 'INVALID';
    END IF;
    SELECT * INTO existing FROM workload_key_state WHERE issuer=p_issuer AND public_key=p_key FOR UPDATE;
    IF FOUND THEN
        IF existing.withdrawn_at IS NOT NULL THEN RETURN 'WITHDRAWN'; END IF;
        IF existing.admitted_via <> 'controller' THEN RETURN 'OPERATOR_OWNED'; END IF;
        RETURN 'ADMITTED';
    END IF;
    INSERT INTO workload_key_state (issuer,public_key,admitted_at,admitted_by,admitted_via,scopes)
        VALUES (p_issuer,p_key,clock_timestamp(),p_actor,'controller',ARRAY[p_scope]);
    RETURN 'ADMITTED';
END $$;

-- Withdraws every current controller-admitted key of one workload issuer. Operator rows are never touched.
CREATE FUNCTION withdraw_controller_workload_keys(p_issuer text, p_actor text) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    changed integer;
BEGIN
    IF p_issuer !~ '^fp\.workload\.[0-9a-f]{64}$' OR p_actor !~ '^[A-Za-z0-9._:-]{1,128}$' THEN
        RETURN -1;
    END IF;
    UPDATE workload_key_state SET withdrawn_at=clock_timestamp(), withdrawn_by=p_actor
        WHERE issuer=p_issuer AND admitted_via='controller' AND withdrawn_at IS NULL;
    GET DIAGNOSTICS changed = ROW_COUNT;
    RETURN changed;
END $$;

REVOKE ALL ON FUNCTION admit_controller_workload_key(text,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION withdraw_controller_workload_keys(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admit_controller_workload_key(text,text,text,text) TO fp_identity_runtime;
GRANT EXECUTE ON FUNCTION withdraw_controller_workload_keys(text,text) TO fp_identity_runtime;
