CREATE FUNCTION create_identity_binding(target uuid, provider_key text, external_subject text)
RETURNS boolean LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
    INSERT INTO identity_binding (issuer,subject,provider_id,user_id)
        SELECT issuer,external_subject,id,target FROM provider WHERE id=provider_key
        ON CONFLICT DO NOTHING;
    RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION create_identity_binding(uuid,text,text) FROM PUBLIC,fp_identity_runtime;

CREATE FUNCTION link_federated_identity(session_hash bytea, provider_key text, external_issuer text,
    external_subject text, workload_key text, proof_id text, deadline timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    actor uuid;
BEGIN
    SELECT user_id INTO actor FROM current_platform_session WHERE digest=session_hash;
    IF NOT FOUND THEN RETURN false; END IF;
    PERFORM FROM canonical_user WHERE id=actor AND enabled FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;
    PERFORM FROM platform_session WHERE digest=session_hash FOR UPDATE;
    PERFORM FROM provider WHERE id=provider_key AND asserting_workload=workload_key
        AND issuer=external_issuer AND enabled FOR SHARE;
    IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM current_platform_session WHERE digest=session_hash)
        OR clock_timestamp()>=deadline THEN RETURN false; END IF;
    INSERT INTO consumed_proof (workload,jti,expires_at)
        VALUES (workload_key,proof_id,deadline) ON CONFLICT DO NOTHING;
    IF NOT FOUND OR NOT create_identity_binding(actor,provider_key,external_subject) THEN RETURN false; END IF;
    INSERT INTO identity_operator_journal(id,action,actor,user_id,provider_id)
        VALUES (gen_random_uuid(),'link-federated-identity',actor::text,actor,provider_key);
    RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION link_federated_identity(bytea,text,text,text,text,text,timestamptz) FROM PUBLIC,fp_identity_runtime;
GRANT EXECUTE ON FUNCTION link_federated_identity(bytea,text,text,text,text,text,timestamptz) TO fp_identity_runtime;
