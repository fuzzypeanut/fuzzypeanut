-- Source and publisher-trust administration from the administrative Shell (PRD 0031 increment 5, decisions D-2
-- and D-3). The administrative Gateway calls these functions only after Authorization allowed the administrator
-- platform.sources.manage, signing with a key admitted for catalog administration in that organization. Every
-- change writes a registry_journal row naming the administrator and the key fingerprint, and an Audit record in
-- the administrator's organization. Nothing here reads a source index: trust comes only from the administrator.

-- Revision of the configured sources. Any change to a source's location, key or state moves it, including changes
-- the operator makes with `catalog source`; refreshes and fetches do not.
CREATE TABLE registry_source_state (
    singleton boolean PRIMARY KEY CHECK (singleton),
    generation bigint NOT NULL CHECK (generation >= 0)
);
INSERT INTO registry_source_state VALUES (true,0);
REVOKE ALL ON registry_source_state FROM PUBLIC,fp_registry_runtime;

CREATE FUNCTION registry_source_changed() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
    UPDATE registry_source_state SET generation=generation+1 WHERE singleton;
    RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION registry_source_changed() FROM PUBLIC,fp_registry_runtime;
CREATE TRIGGER registry_source_changed AFTER INSERT OR DELETE OR UPDATE OF url,fingerprint,enabled,private_network
    ON registry_source FOR EACH STATEMENT EXECUTE FUNCTION registry_source_changed();

-- Administrative events for the platform Audit ledger. The Registry's serving process delivers undelivered rows
-- with its own writer key; Audit accepts an identical replay, so retries are safe.
CREATE TABLE registry_audit_outbox (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    organization text NOT NULL CHECK (organization ~ '^[A-Za-z0-9._:-]{1,128}$'),
    actor uuid NOT NULL,
    action text NOT NULL CHECK (action ~ '^fp\.registry\.[a-z]+\.[a-z]+$' AND length(action) <= 96),
    target text NOT NULL CHECK (target ~ '^[A-Za-z0-9._:-]{1,128}$'),
    request_id uuid NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    delivered_at timestamptz
);
CREATE INDEX registry_audit_outbox_pending ON registry_audit_outbox (occurred_at,id) WHERE delivered_at IS NULL;
REVOKE ALL ON registry_audit_outbox FROM PUBLIC,fp_registry_runtime;
GRANT SELECT ON registry_audit_outbox TO fp_registry_runtime;
GRANT UPDATE (delivered_at) ON registry_audit_outbox TO fp_registry_runtime;

-- One receipt per administrative request, so a retried request returns its first result.
CREATE TABLE registry_trust_admin_receipt (
    organization text NOT NULL,
    request_id uuid NOT NULL,
    actor uuid NOT NULL,
    command jsonb NOT NULL,
    revision bigint NOT NULL,
    PRIMARY KEY (organization,request_id)
);
REVOKE ALL ON registry_trust_admin_receipt FROM PUBLIC,fp_registry_runtime;

CREATE FUNCTION registry_trust_admin_signer(org text, signing_issuer text, signing_key text, signing_pem text,
    deadline timestamptz) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT EXISTS (SELECT FROM registry_controller_key WHERE organization=org AND issuer=signing_issuer
        AND key_id=signing_key AND public_key=signing_pem AND allow_catalog_admin AND NOT withdrawn)
        AND deadline>clock_timestamp() AND NOT pg_is_in_recovery()
$$;
REVOKE ALL ON FUNCTION registry_trust_admin_signer(text,text,text,text,timestamptz) FROM PUBLIC,fp_registry_runtime;

-- The replay of request in org: its saved revision, IDEMPOTENCY_CONFLICT for a different command, or NULL.
CREATE FUNCTION registry_trust_admin_replay(org text, request uuid, actor_id uuid, change jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    receipt registry_trust_admin_receipt%ROWTYPE;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(org||'/'||request::text,0));
    SELECT * INTO receipt FROM registry_trust_admin_receipt WHERE organization=org AND request_id=request;
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF receipt.actor=actor_id AND receipt.command=change THEN RETURN jsonb_build_object('revision',receipt.revision); END IF;
    RETURN jsonb_build_object('code','IDEMPOTENCY_CONFLICT');
END;
$$;
REVOKE ALL ON FUNCTION registry_trust_admin_replay(text,uuid,uuid,jsonb) FROM PUBLIC,fp_registry_runtime;

CREATE FUNCTION registry_browser_sources(org text, signing_issuer text, signing_key text, signing_pem text,
    deadline timestamptz) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
    IF NOT registry_trust_admin_signer(org,signing_issuer,signing_key,signing_pem,deadline) THEN RETURN NULL; END IF;
    RETURN jsonb_build_object('revision',(SELECT generation FROM registry_source_state WHERE singleton),
        'sources',coalesce((SELECT jsonb_agg(jsonb_build_object('name',s.name,'url',s.url,'fingerprint',s.fingerprint,
            'enabled',s.enabled,'privateNetwork',s.private_network,'serial',s.last_serial,'indexDigest',i.digest,
            'expired',i.expired,
            'fetchedAt',to_char(i.fetched_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"'),
            'busy',EXISTS (SELECT FROM registry_fetch_job j WHERE j.source=s.name AND j.state IN ('queued','fetching')))
            ORDER BY s.name)
        FROM registry_source s LEFT JOIN registry_source_index i ON i.source=s.name),'[]'::jsonb));
END;
$$;

-- change: {operation: add|enable|disable|remove, name, fingerprint, url and privateNetwork for add}. The Registry
-- service has already checked the name, location and fingerprint with the rules `catalog source add` applies. An
-- existing source is changed only when the fingerprint shown to the administrator is still its key's.
CREATE FUNCTION registry_browser_change_source(org text, actor_id uuid, request uuid, expected bigint, change jsonb,
    signing_issuer text, signing_key text, signing_pem text, deadline timestamptz) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    operation text := change->>'operation';
    source_name text := change->>'name';
    source_key text := change->>'fingerprint';
    existing registry_source%ROWTYPE;
    replay jsonb;
    revised bigint;
BEGIN
    IF NOT registry_trust_admin_signer(org,signing_issuer,signing_key,signing_pem,deadline) THEN
        RETURN jsonb_build_object('code','ACCESS_DENIED');
    END IF;
    IF operation NOT IN ('add','enable','disable','remove') OR source_name IS NULL OR source_key !~ '^[0-9a-f]{64}$' THEN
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
    ELSE
        IF NOT FOUND THEN RETURN jsonb_build_object('code','SOURCE_UNKNOWN'); END IF;
        IF existing.fingerprint<>source_key THEN RETURN jsonb_build_object('code','SOURCE_CONFLICT'); END IF;
        IF operation='remove' THEN
            IF EXISTS (SELECT FROM registry_fetch_job WHERE source=source_name AND state IN ('queued','fetching')) THEN
                RETURN jsonb_build_object('code','SOURCE_BUSY');
            END IF;
            DELETE FROM registry_source WHERE name=source_name;
        ELSE
            UPDATE registry_source SET enabled=(operation='enable') WHERE name=source_name;
        END IF;
        INSERT INTO registry_journal(operator,action,subject)
            VALUES (actor_id::text,'source-'||operation,source_name||' '||source_key);
    END IF;
    INSERT INTO registry_audit_outbox(organization,actor,action,target,request_id)
        VALUES (org,actor_id,'fp.registry.source.'||operation,source_name||':'||source_key,request);
    SELECT generation INTO revised FROM registry_source_state WHERE singleton;
    INSERT INTO registry_trust_admin_receipt VALUES (org,request,actor_id,change,revised);
    RETURN jsonb_build_object('revision',revised);
END;
$$;

CREATE FUNCTION registry_browser_trust(org text, signing_issuer text, signing_key text, signing_pem text,
    deadline timestamptz) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
    IF NOT registry_trust_admin_signer(org,signing_issuer,signing_key,signing_pem,deadline) THEN RETURN NULL; END IF;
    RETURN (SELECT jsonb_build_object('revision',generation,'trust',trust) FROM registry_authority WHERE singleton);
END;
$$;

-- Keeps every approval and installation intent whose package is signed by a key that stays active in the new trust
-- at the new trust generation, so adding a publisher, or revoking one, does not withdraw packages signed by other
-- keys. Packages signed by a revoked key keep the previous generation, so they lose eligibility and are withdrawn
-- by the existing generation checks (ADR 008). Key material, publisher and namespace of an existing key never change.
CREATE FUNCTION registry_carry_trust_forward(old_generation bigint, new_generation bigint, replacement jsonb) RETURNS void
LANGUAGE sql SET search_path=pg_catalog,public,pg_temp AS $$
    UPDATE registry_approval p SET trust_generation=new_generation FROM registry_candidate c
    WHERE p.trust_generation=old_generation AND c.digest=p.candidate AND c.architecture=p.architecture
        AND replacement->(c.manifest->'integrity'->>'keyId')->>'status'='active';
    UPDATE registry_intent i SET trust_generation=new_generation FROM registry_candidate c
    WHERE i.trust_generation=old_generation AND c.digest=i.candidate AND c.architecture=i.architecture
        AND replacement->(c.manifest->'integrity'->>'keyId')->>'status'='active';
$$;
REVOKE ALL ON FUNCTION registry_carry_trust_forward(bigint,bigint,jsonb) FROM PUBLIC,fp_registry_runtime;

-- operation trust adds key_id as an active key; revoke marks the active key_id revoked. The Registry service built
-- replacement from the trust at generation expected and checked it like `catalog trust`; this also requires that
-- replacement differs from the current trust in key_id alone, and only as the operation allows.
CREATE FUNCTION registry_browser_change_trust(org text, actor_id uuid, request uuid, expected bigint, operation text,
    key_id text, fingerprint text, replacement jsonb, signing_issuer text, signing_key text, signing_pem text,
    deadline timestamptz) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    command jsonb := jsonb_build_object('operation',operation,'keyId',key_id,'fingerprint',fingerprint,
        'key',replacement->key_id);
    authority registry_authority%ROWTYPE;
    entry jsonb := replacement->key_id;
    replay jsonb;
    revised bigint;
BEGIN
    IF NOT registry_trust_admin_signer(org,signing_issuer,signing_key,signing_pem,deadline) THEN
        RETURN jsonb_build_object('code','ACCESS_DENIED');
    END IF;
    IF operation NOT IN ('trust','revoke') OR fingerprint !~ '^[0-9a-f]{64}$' OR jsonb_typeof(entry)<>'object' THEN
        RETURN jsonb_build_object('code','INVALID_REQUEST');
    END IF;
    replay := registry_trust_admin_replay(org,request,actor_id,command);
    IF replay IS NOT NULL THEN RETURN replay; END IF;
    SELECT * INTO authority FROM registry_authority WHERE singleton FOR UPDATE;
    IF authority.generation<>expected THEN RETURN jsonb_build_object('code','STALE_GENERATION'); END IF;
    IF (replacement - key_id)<>(authority.trust - key_id)
        OR (operation='trust' AND (authority.trust ? key_id OR entry->>'status'<>'active'))
        OR (operation='revoke' AND (authority.trust->key_id->>'status' IS DISTINCT FROM 'active'
            OR entry<>((authority.trust->key_id)||'{"status":"revoked"}')))
    THEN
        RETURN jsonb_build_object('code','INVALID_TRUST_TRANSITION');
    END IF;
    UPDATE registry_authority SET generation=generation+1,trust=replacement WHERE singleton RETURNING generation INTO revised;
    PERFORM registry_carry_trust_forward(authority.generation,revised,replacement);
    INSERT INTO registry_journal(operator,action,subject) VALUES (actor_id::text,
        CASE operation WHEN 'trust' THEN 'publisher-trust' ELSE 'publisher-revoke' END,
        revised||' '||key_id||' '||(entry->>'publisher')||' '||(entry->>'namespace')||' '||fingerprint);
    INSERT INTO registry_audit_outbox(organization,actor,action,target,request_id)
        VALUES (org,actor_id,'fp.registry.publisher.'||operation,fingerprint,request);
    INSERT INTO registry_trust_admin_receipt VALUES (org,request,actor_id,command,revised);
    RETURN jsonb_build_object('revision',revised);
END;
$$;

REVOKE ALL ON FUNCTION registry_browser_sources(text,text,text,text,timestamptz),
    registry_browser_change_source(text,uuid,uuid,bigint,jsonb,text,text,text,timestamptz),
    registry_browser_trust(text,text,text,text,timestamptz),
    registry_browser_change_trust(text,uuid,uuid,bigint,text,text,text,jsonb,text,text,text,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION registry_browser_sources(text,text,text,text,timestamptz),
    registry_browser_change_source(text,uuid,uuid,bigint,jsonb,text,text,text,timestamptz),
    registry_browser_trust(text,text,text,text,timestamptz),
    registry_browser_change_trust(text,uuid,uuid,bigint,text,text,text,jsonb,text,text,text,timestamptz)
    TO fp_registry_runtime;
