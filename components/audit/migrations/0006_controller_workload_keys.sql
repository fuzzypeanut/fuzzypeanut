-- Audit writer keys admitted by the deployment controller for workloads whose signed manifest declares
-- `audit: true` (PRD 0031 Q1, Q2). A controller row is the whole trust record for one fp.workload.* issuer: its key,
-- its single scope and the one organization its fence belongs to. Operator rows keep the bundle-plus-row rule. The
-- runtime admits or withdraws only through the functions below, which accept nothing but the fp.workload.<64 hex>
-- pattern and `audit:write`. Withdrawal keeps the tombstone.
ALTER TABLE workload_key_state
    ADD COLUMN admitted_via varchar(16) NOT NULL DEFAULT 'operator'
        CHECK (admitted_via IN ('operator','controller')),
    ADD COLUMN scopes text[],
    ADD COLUMN organization_id varchar(128),
    ADD CONSTRAINT workload_key_state_controller_shape CHECK (admitted_via = 'operator' OR (
        issuer ~ '^fp\.workload\.[0-9a-f]{64}$' AND scopes = ARRAY['audit:write']::text[]
        AND organization_id ~ '^[A-Za-z0-9._:-]{1,128}$'));
CREATE INDEX workload_key_state_controller ON workload_key_state(issuer)
    WHERE admitted_via = 'controller' AND withdrawn_at IS NULL;

CREATE FUNCTION admit_controller_workload_key(p_issuer text, p_key text, p_scope text, p_organization text,
    p_actor text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    existing workload_key_state%ROWTYPE;
BEGIN
    IF p_issuer !~ '^fp\.workload\.[0-9a-f]{64}$' OR p_scope <> 'audit:write'
        OR p_key !~ '^-----BEGINPUBLICKEY-----[A-Za-z0-9+/=]{60}-----ENDPUBLICKEY-----$'
        OR p_organization !~ '^[A-Za-z0-9._:-]{1,128}$' OR p_actor !~ '^[A-Za-z0-9._:-]{1,128}$' THEN
        RETURN 'INVALID';
    END IF;
    SELECT * INTO existing FROM workload_key_state WHERE issuer=p_issuer AND public_key=p_key FOR UPDATE;
    IF FOUND THEN
        IF existing.withdrawn_at IS NOT NULL THEN RETURN 'WITHDRAWN'; END IF;
        IF existing.admitted_via <> 'controller' THEN RETURN 'OPERATOR_OWNED'; END IF;
        IF existing.organization_id <> p_organization THEN RETURN 'INVALID'; END IF;
        RETURN 'ADMITTED';
    END IF;
    INSERT INTO workload_key_state (issuer,public_key,admitted_at,admitted_by,admitted_via,scopes,organization_id)
        VALUES (p_issuer,p_key,clock_timestamp(),p_actor,'controller',ARRAY[p_scope],p_organization);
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

REVOKE ALL ON FUNCTION admit_controller_workload_key(text,text,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION withdraw_controller_workload_keys(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admit_controller_workload_key(text,text,text,text,text) TO fp_audit_runtime;
GRANT EXECUTE ON FUNCTION withdraw_controller_workload_keys(text,text) TO fp_audit_runtime;
