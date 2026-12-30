-- PRD 0100, calls between applications (contracts/services/v1.md): grants, single-use proofs, call tokens and limits.
-- The runtime reaches these tables only through the functions below. Every function that changes a grant takes the
-- organization's lock first, so that a confirmation and the end of an installation cannot pass each other.

-- Every admission by the controller includes the two scopes. Keys that it admitted before receive them here.
ALTER TABLE workload_key_state DROP CONSTRAINT workload_key_state_controller_shape;
UPDATE workload_key_state SET scopes=ARRAY['authorization:sharing-directory','authorization:application-access',
    'authorization:service-call','authorization:service-check']::text[] WHERE admitted_via='controller';
ALTER TABLE workload_key_state ADD CONSTRAINT workload_key_state_controller_shape CHECK (admitted_via = 'operator' OR (
    issuer ~ '^fp\.workload\.[0-9a-f]{64}$'
    AND scopes = ARRAY['authorization:sharing-directory','authorization:application-access',
        'authorization:service-call','authorization:service-check']::text[]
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
            ARRAY[p_scope,'authorization:application-access','authorization:service-call','authorization:service-check'],
            p_organization,p_plugin);
    RETURN 'ADMITTED';
END $$;

CREATE TABLE service_grant (
    grant_id uuid PRIMARY KEY,
    organization_id varchar(128) NOT NULL,
    created_by uuid NOT NULL,
    request_id uuid NOT NULL,
    consumer varchar(128) NOT NULL CHECK (consumer ~ '^[A-Za-z0-9._:-]{1,128}$'),
    provider varchar(128) NOT NULL CHECK (provider ~ '^[A-Za-z0-9._:-]{1,128}$'),
    interface varchar(128) NOT NULL CHECK (interface ~ '^[A-Za-z0-9._:-]{1,128}$'),
    major integer NOT NULL CHECK (major BETWEEN 1 AND 9999),
    destination_id varchar(128) NOT NULL CHECK (destination_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
    directions text[] NOT NULL CHECK (directions IN (ARRAY['call'],ARRAY['call','return'])),
    consumer_installation bigint NOT NULL CHECK (consumer_installation > 0),
    provider_installation bigint NOT NULL CHECK (provider_installation > 0),
    consumer_set_aside boolean NOT NULL DEFAULT false,
    provider_set_aside boolean NOT NULL DEFAULT false,
    state varchar(16) NOT NULL DEFAULT 'requested' CHECK (state IN ('requested','active','withdrawn')),
    revision bigint NOT NULL DEFAULT 1,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '7 days',
    confirmed_at timestamptz,
    confirmed_by uuid,
    withdrawn_at timestamptz,
    withdrawn_by uuid,
    calls bigint NOT NULL DEFAULT 0,
    last_success_at timestamptz,
    last_failure_at timestamptz,
    last_failure_code varchar(64),
    UNIQUE (organization_id,created_by,request_id),
    CHECK (consumer <> provider),
    CHECK ((state='withdrawn') = (withdrawn_at IS NOT NULL)),
    CHECK (state <> 'active' OR confirmed_at IS NOT NULL AND confirmed_by IS NOT NULL)
);
CREATE INDEX service_grant_consumer ON service_grant(organization_id,consumer);
CREATE INDEX service_grant_provider ON service_grant(organization_id,provider);

-- One row for each accepted proof, which makes it single-use, and for the call that it became. Rows live for 20 minutes:
-- longer than a proof is valid and longer than a call can be named as a parent.
CREATE TABLE service_call (
    call_id uuid PRIMARY KEY,
    issuer varchar(128) NOT NULL,
    public_key text NOT NULL,
    jti uuid NOT NULL,
    organization_id varchar(128) NOT NULL,
    caller varchar(128) NOT NULL,
    depth smallint NOT NULL CHECK (depth BETWEEN 1 AND 3),
    method varchar(8) NOT NULL,
    content_digest varchar(43) NOT NULL,
    grant_id uuid,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    callee varchar(128),
    interface varchar(128),
    major integer,
    operation varchar(2048),
    member_id uuid,
    token_digest bytea UNIQUE CHECK (length(token_digest)=32),
    issued_at timestamptz,
    verified_at timestamptz,
    finished_at timestamptz,
    UNIQUE (issuer,jti),
    CHECK (grant_id IS NULL OR member_id IS NULL)
);
CREATE INDEX service_call_age ON service_call(created_at);

CREATE TABLE service_call_rate (
    organization_id varchar(128) NOT NULL,
    subject varchar(160) NOT NULL,
    minute timestamptz NOT NULL,
    calls integer NOT NULL,
    PRIMARY KEY (organization_id,subject,minute)
);
CREATE INDEX service_call_rate_age ON service_call_rate(minute);

-- What Audit is to receive, written in the transaction of the change. No label, destination, body or query.
CREATE TABLE service_event (
    event_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id varchar(128) NOT NULL,
    action varchar(64) NOT NULL,
    grant_id uuid,
    consumer varchar(128) NOT NULL,
    provider varchar(128),
    actor uuid,
    code varchar(64),
    minute timestamptz,
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    delivered_at timestamptz
);
CREATE INDEX service_event_waiting ON service_event(occurred_at) WHERE delivered_at IS NULL;
CREATE UNIQUE INDEX service_event_refusal ON service_event(organization_id,consumer,
    coalesce(grant_id,'00000000-0000-0000-0000-000000000000'::uuid),code,minute) WHERE action='fp.services.call';

CREATE FUNCTION service_grant_status(g service_grant) RETURNS text
LANGUAGE sql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT CASE WHEN g.state='withdrawn' OR g.state='requested' AND g.expires_at<=clock_timestamp() THEN 'withdrawn'
        WHEN g.state='requested' THEN 'requested'
        WHEN g.consumer_set_aside OR g.provider_set_aside THEN 'setAside' ELSE 'active' END
$$;

CREATE FUNCTION service_grant_view(g service_grant) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT jsonb_strip_nulls(jsonb_build_object('grantId',g.grant_id,'revision',g.revision,'consumer',g.consumer,
        'provider',g.provider,'interface',g.interface,'major',g.major,'destinationId',g.destination_id,
        'directions',to_jsonb(g.directions),'state',service_grant_status(g),
        'consumerInstallation',g.consumer_installation,'providerInstallation',g.provider_installation,
        'createdAt',to_char(g.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"'),'createdBy',g.created_by,
        'expiresAt',CASE WHEN g.state='requested' THEN to_char(g.expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"') END,
        'confirmedAt',to_char(g.confirmed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"'),'confirmedBy',g.confirmed_by,
        'lastSuccessAt',to_char(g.last_success_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"'),
        'lastFailureAt',to_char(g.last_failure_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"'),
        'lastFailureCode',g.last_failure_code))
$$;

CREATE FUNCTION service_grants_lock(org text) RETURNS void
LANGUAGE sql SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT pg_advisory_xact_lock(hashtextextended('fp.service-grants:'||org,0))
$$;

-- The caller has checked the member against this revision of the policy. Another revision needs another check.
CREATE FUNCTION service_policy_holds(org text, checked bigint, deadline bigint) RETURNS boolean
LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
    PERFORM 1 FROM organization_policy WHERE organization_id=org AND revision=checked FOR SHARE;
    RETURN FOUND AND clock_timestamp()<to_timestamp(deadline);
END $$;

CREATE FUNCTION service_grant_request(org text, who uuid, request uuid, command jsonb, deadline bigint, checked bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    found_grant service_grant%ROWTYPE;
    wanted text[];
BEGIN
    PERFORM service_grants_lock(org);
    IF NOT service_policy_holds(org,checked,deadline) THEN RETURN '{"code":"POLICY_CHANGED"}'; END IF;
    wanted := CASE WHEN command->'directions' ? 'return' THEN ARRAY['call','return'] ELSE ARRAY['call'] END;
    SELECT * INTO found_grant FROM service_grant WHERE organization_id=org AND created_by=who AND request_id=request;
    IF FOUND THEN
        IF (found_grant.consumer::text,found_grant.provider::text,found_grant.interface::text,found_grant.major,
            found_grant.destination_id::text,found_grant.directions) IS DISTINCT FROM (command->>'consumer',
            command->>'provider',command->>'interface',(command->>'major')::integer,command->>'destinationId',wanted) THEN
            RETURN '{"code":"REQUEST_CONFLICT"}';
        END IF;
        RETURN jsonb_build_object('grant',service_grant_view(found_grant));
    END IF;
    DELETE FROM service_grant WHERE organization_id=org AND state='requested' AND expires_at<=clock_timestamp()-interval '30 days';
    IF (SELECT count(*) FROM service_grant g WHERE organization_id=org AND service_grant_status(g)='requested')>=50 THEN
        RETURN '{"code":"GRANT_LIMIT"}';
    END IF;
    INSERT INTO service_grant(grant_id,organization_id,created_by,request_id,consumer,provider,interface,major,
        destination_id,directions,consumer_installation,provider_installation)
        VALUES (gen_random_uuid(),org,who,request,command->>'consumer',command->>'provider',command->>'interface',
            (command->>'major')::integer,command->>'destinationId',wanted,
            (command->>'consumerInstallation')::bigint,(command->>'providerInstallation')::bigint)
        RETURNING * INTO found_grant;
    INSERT INTO service_event(organization_id,action,grant_id,consumer,provider,actor)
        VALUES (org,'fp.services.grant.request',found_grant.grant_id,found_grant.consumer,found_grant.provider,who);
    RETURN jsonb_build_object('grant',service_grant_view(found_grant));
END $$;

CREATE FUNCTION service_grant_confirm(org text, who uuid, wanted uuid, seen bigint, consumer_now bigint,
    provider_now bigint, deadline bigint, checked bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    g service_grant%ROWTYPE;
BEGIN
    PERFORM service_grants_lock(org);
    IF NOT service_policy_holds(org,checked,deadline) THEN RETURN '{"code":"POLICY_CHANGED"}'; END IF;
    SELECT * INTO g FROM service_grant WHERE organization_id=org AND grant_id=wanted FOR UPDATE;
    IF NOT FOUND OR service_grant_status(g)='withdrawn' THEN RETURN '{"code":"GRANT_UNKNOWN"}'; END IF;
    IF g.state='active' THEN
        IF service_grant_status(g)='active' AND g.confirmed_by=who AND g.revision=seen+1 THEN
            RETURN jsonb_build_object('grant',service_grant_view(g));
        END IF;
        RETURN '{"code":"REVISION_CONFLICT"}';
    END IF;
    IF g.revision<>seen THEN RETURN '{"code":"REVISION_CONFLICT"}'; END IF;
    IF (g.consumer_installation,g.provider_installation) IS DISTINCT FROM (consumer_now,provider_now) THEN
        RETURN '{"code":"SET_ASIDE"}';
    END IF;
    IF (SELECT count(*) FROM service_grant WHERE organization_id=org AND state='active')>=500 THEN
        RETURN '{"code":"GRANT_LIMIT"}';
    END IF;
    UPDATE service_grant SET state='active',revision=revision+1,confirmed_at=clock_timestamp(),confirmed_by=who
        WHERE grant_id=wanted RETURNING * INTO g;
    INSERT INTO service_event(organization_id,action,grant_id,consumer,provider,actor)
        VALUES (org,'fp.services.grant.confirm',wanted,g.consumer,g.provider,who);
    RETURN jsonb_build_object('grant',service_grant_view(g));
END $$;

CREATE FUNCTION service_grant_withdraw(org text, who uuid, wanted uuid, seen bigint, deadline bigint, checked bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    g service_grant%ROWTYPE;
BEGIN
    PERFORM service_grants_lock(org);
    IF NOT service_policy_holds(org,checked,deadline) THEN RETURN '{"code":"POLICY_CHANGED"}'; END IF;
    SELECT * INTO g FROM service_grant WHERE organization_id=org AND grant_id=wanted FOR UPDATE;
    IF NOT FOUND THEN RETURN '{"code":"GRANT_UNKNOWN"}'; END IF;
    IF g.state<>'withdrawn' THEN
        IF g.revision<>seen THEN RETURN '{"code":"REVISION_CONFLICT"}'; END IF;
        UPDATE service_grant SET state='withdrawn',revision=revision+1,withdrawn_at=clock_timestamp(),withdrawn_by=who
            WHERE grant_id=wanted RETURNING * INTO g;
        INSERT INTO service_event(organization_id,action,grant_id,consumer,provider,actor)
            VALUES (org,'fp.services.grant.withdraw',wanted,g.consumer,g.provider,who);
    END IF;
    RETURN jsonb_build_object('grant',service_grant_view(g));
END $$;

-- Requests and confirmed grants that are not withdrawn, at most 50 and 500.
CREATE FUNCTION service_grant_list(org text, only_consumer text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT coalesce(jsonb_agg(service_grant_view(g) ORDER BY g.created_at,g.grant_id),'[]'::jsonb)
    FROM service_grant g WHERE organization_id=org AND (only_consumer IS NULL OR consumer=only_consumer)
        AND service_grant_status(g)<>'withdrawn'
$$;

-- What the end or the restoring of an installation does to the grants of PLUGIN, on either side of them. PRD 0102 calls
-- it once for each event, in the transaction that records the event.
CREATE FUNCTION service_grants_lifecycle(org text, plugin text, event text, installation bigint) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    touched integer;
BEGIN
    IF org IS NULL OR plugin IS NULL OR installation IS NULL OR installation<1
        OR event IS NULL OR event NOT IN ('set-aside','restore','delete') THEN
        RAISE EXCEPTION 'invalid lifecycle event';
    END IF;
    PERFORM service_grants_lock(org);
    IF event='delete' THEN
        WITH gone AS (DELETE FROM service_grant g WHERE organization_id=org
                AND (g.consumer=plugin AND consumer_installation<=installation
                    OR g.provider=plugin AND provider_installation<=installation) RETURNING g.*)
        INSERT INTO service_event(organization_id,action,grant_id,consumer,provider)
            SELECT org,'fp.services.grant.delete',grant_id,consumer,provider FROM gone;
    ELSIF event='set-aside' THEN
        WITH changed AS (UPDATE service_grant g SET revision=revision+1,
                state=CASE WHEN g.state='requested' THEN 'withdrawn' ELSE g.state END,
                withdrawn_at=CASE WHEN g.state='requested' THEN clock_timestamp() END,
                consumer_set_aside=consumer_set_aside OR g.consumer=plugin,
                provider_set_aside=provider_set_aside OR g.provider=plugin
            WHERE organization_id=org AND g.state<>'withdrawn'
                AND (g.consumer=plugin AND consumer_installation<=installation AND NOT consumer_set_aside
                    OR g.provider=plugin AND provider_installation<=installation AND NOT provider_set_aside) RETURNING g.*)
        INSERT INTO service_event(organization_id,action,grant_id,consumer,provider)
            SELECT org,'fp.services.grant.set-aside',grant_id,consumer,provider FROM changed;
    ELSE
        WITH changed AS (UPDATE service_grant g SET revision=revision+1,
                consumer_set_aside=consumer_set_aside AND g.consumer<>plugin,
                provider_set_aside=provider_set_aside AND g.provider<>plugin,
                consumer_installation=CASE WHEN g.consumer=plugin THEN installation ELSE consumer_installation END,
                provider_installation=CASE WHEN g.provider=plugin THEN installation ELSE provider_installation END
            WHERE organization_id=org AND g.state='active'
                AND (g.consumer=plugin AND consumer_set_aside AND consumer_installation<installation
                    OR g.provider=plugin AND provider_set_aside AND provider_installation<installation) RETURNING g.*)
        INSERT INTO service_event(organization_id,action,grant_id,consumer,provider)
            SELECT org,'fp.services.grant.restore',grant_id,consumer,provider FROM changed;
    END IF;
    GET DIAGNOSTICS touched = ROW_COUNT;
    RETURN touched;
END $$;

CREATE FUNCTION service_key_holds(p_issuer text, p_key text) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT NOT pg_is_in_recovery() AND EXISTS (SELECT FROM workload_key_state WHERE issuer=p_issuer AND public_key=p_key
        AND admitted_via='controller' AND admitted_at IS NOT NULL AND withdrawn_at IS NULL)
$$;

CREATE FUNCTION service_call_count(org text, what text, allowed integer) RETURNS boolean
LANGUAGE sql SET search_path=pg_catalog,public,pg_temp AS $$
    INSERT INTO service_call_rate AS r VALUES (org,what,date_trunc('minute',clock_timestamp()),1)
        ON CONFLICT (organization_id,subject,minute) DO UPDATE SET calls=least(r.calls+1,allowed+1)
        RETURNING calls<=allowed
$$;

CREATE FUNCTION service_call_refuse(org text, who text, wanted uuid, reason text) RETURNS jsonb
LANGUAGE sql SET search_path=pg_catalog,public,pg_temp AS $$
    INSERT INTO service_event(organization_id,action,grant_id,consumer,code,minute)
        VALUES (org,'fp.services.call',wanted,who,reason,date_trunc('minute',clock_timestamp())) ON CONFLICT DO NOTHING;
    SELECT jsonb_build_object('code',reason)
$$;

-- Why WHO may not use the grant now, or null.
CREATE FUNCTION service_grant_refusal(g service_grant, org text, who text) RETURNS text
LANGUAGE sql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT CASE WHEN g.grant_id IS NULL OR g.organization_id<>org OR who NOT IN (g.consumer,g.provider) THEN 'GRANT_UNKNOWN'
        WHEN service_grant_status(g)='withdrawn' THEN 'GRANT_WITHDRAWN'
        WHEN service_grant_status(g)='requested' THEN 'NOT_CONFIRMED'
        WHEN service_grant_status(g)='setAside' THEN 'SET_ASIDE'
        WHEN who=g.provider AND NOT 'return'=ANY(g.directions) THEN 'CALL_DENIED' END
$$;

-- Uses up a verified proof. ORG and WHO come from the admission of the key.
CREATE FUNCTION service_call_admit(p_issuer text, p_key text, org text, who text, p_jti uuid, p_method text,
    p_digest text, p_parent uuid, p_grant uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    g service_grant%ROWTYPE;
    id uuid := gen_random_uuid();
    level integer := 1;
    reason text;
BEGIN
    IF NOT service_key_holds(p_issuer,p_key) THEN RETURN '{"code":"PROOF_INVALID"}'; END IF;
    -- Before the limit: that answer says that nothing was sent, which a repeated proof cannot claim.
    IF EXISTS (SELECT FROM service_call WHERE issuer=p_issuer AND jti=p_jti) THEN RETURN '{"code":"PROOF_REPLAYED"}'; END IF;
    IF NOT service_call_count(org,'application:'||who,1200) THEN RETURN '{"code":"CALL_LIMIT"}'; END IF;
    IF p_parent IS NOT NULL THEN
        SELECT depth+1 INTO level FROM service_call WHERE call_id=p_parent AND organization_id=org AND callee=who
            AND verified_at>clock_timestamp()-interval '15 minutes';
        IF NOT FOUND THEN reason := 'CALL_DENIED'; ELSIF level>3 THEN reason := 'LOOP_LIMIT'; END IF;
    END IF;
    INSERT INTO service_call(call_id,issuer,public_key,jti,organization_id,caller,depth,method,content_digest,grant_id)
        VALUES (id,p_issuer,p_key,p_jti,org,who,CASE WHEN reason IS NULL THEN level ELSE 1 END,p_method,p_digest,p_grant)
        ON CONFLICT (issuer,jti) DO NOTHING;
    IF NOT FOUND THEN RETURN '{"code":"PROOF_REPLAYED"}'; END IF;
    IF random()<0.02 THEN
        DELETE FROM service_call WHERE call_id IN (SELECT call_id FROM service_call
            WHERE created_at<clock_timestamp()-interval '20 minutes' LIMIT 1000 FOR UPDATE SKIP LOCKED);
        DELETE FROM service_call_rate WHERE (organization_id,subject,minute) IN (SELECT organization_id,subject,minute
            FROM service_call_rate WHERE minute<clock_timestamp()-interval '5 minutes' LIMIT 1000 FOR UPDATE SKIP LOCKED);
    END IF;
    IF p_grant IS NOT NULL AND reason IS NULL THEN
        SELECT * INTO g FROM service_grant WHERE grant_id=p_grant;
        reason := service_grant_refusal(g,org,who);
    END IF;
    IF reason IS NOT NULL THEN
        -- A row without a call. It keeps the proof used up.
        UPDATE service_call SET finished_at=clock_timestamp() WHERE call_id=id;
        RETURN service_call_refuse(org,who,CASE WHEN reason<>'GRANT_UNKNOWN' THEN p_grant END,reason);
    END IF;
    RETURN jsonb_strip_nulls(jsonb_build_object('callId',id,'organizationId',org,'callerPluginId',who,'depth',level,
        'direction',CASE WHEN p_grant IS NOT NULL THEN CASE WHEN who=g.consumer THEN 'call' ELSE 'return' END END,
        'grant',CASE WHEN p_grant IS NOT NULL THEN service_grant_view(g) END));
END $$;

-- The token of an admitted call, bound to one provider and one request.
CREATE FUNCTION service_call_issue(p_call uuid, p_callee text, p_interface text, p_major integer, p_operation text,
    p_member uuid, p_depth integer, consumer_now bigint, provider_now bigint, p_token bytea)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    c service_call%ROWTYPE;
    g service_grant%ROWTYPE;
    reason text;
BEGIN
    SELECT * INTO c FROM service_call WHERE call_id=p_call FOR UPDATE;
    IF NOT FOUND OR c.token_digest IS NOT NULL OR c.finished_at IS NOT NULL
        OR c.created_at<clock_timestamp()-interval '30 seconds' THEN RETURN '{"code":"CALL_DENIED"}'; END IF;
    IF (p_member IS NULL) = (c.grant_id IS NULL) OR p_callee=c.caller THEN reason := 'CALL_DENIED';
    ELSIF NOT service_key_holds(c.issuer,c.public_key) THEN reason := 'CALL_DENIED';
    ELSIF greatest(c.depth,p_depth)>3 THEN reason := 'LOOP_LIMIT';
    ELSIF c.grant_id IS NOT NULL THEN
        SELECT * INTO g FROM service_grant WHERE grant_id=c.grant_id;
        reason := service_grant_refusal(g,c.organization_id,c.caller);
        IF reason IS NULL AND (p_callee,p_interface,p_major) IS DISTINCT FROM
            (CASE WHEN c.caller=g.consumer THEN g.provider ELSE g.consumer END::text,g.interface::text,g.major) THEN
            reason := 'CALL_DENIED';
        ELSIF reason IS NULL AND (g.consumer_installation,g.provider_installation)
            IS DISTINCT FROM (consumer_now,provider_now) THEN
            reason := 'SET_ASIDE';
        ELSIF reason IS NULL AND NOT service_call_count(c.organization_id,'grant:'||c.grant_id,300) THEN
            UPDATE service_call SET finished_at=clock_timestamp() WHERE call_id=p_call;
            RETURN '{"code":"CALL_LIMIT"}';
        END IF;
    END IF;
    IF reason IS NOT NULL THEN
        UPDATE service_call SET finished_at=clock_timestamp() WHERE call_id=p_call;
        RETURN service_call_refuse(c.organization_id,c.caller,c.grant_id,reason);
    END IF;
    UPDATE service_call SET callee=p_callee,interface=p_interface,major=p_major,operation=p_operation,member_id=p_member,
        depth=greatest(depth,p_depth),token_digest=p_token,issued_at=clock_timestamp() WHERE call_id=p_call;
    RETURN jsonb_build_object('callId',p_call);
END $$;

-- The provider's question. The token is used up by the first question of the workload that it was issued for.
CREATE FUNCTION service_call_verify(p_issuer text, p_key text, org text, who text, p_token bytea, p_method text,
    p_operation text, p_digest text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    c service_call%ROWTYPE;
    g service_grant%ROWTYPE;
BEGIN
    IF NOT service_key_holds(p_issuer,p_key) THEN RETURN NULL; END IF;
    SELECT * INTO c FROM service_call WHERE token_digest=p_token AND organization_id=org AND callee=who FOR UPDATE;
    IF NOT FOUND OR c.verified_at IS NOT NULL THEN RETURN NULL; END IF;
    IF c.grant_id IS NOT NULL THEN SELECT * INTO g FROM service_grant WHERE grant_id=c.grant_id; END IF;
    IF c.issued_at<=clock_timestamp()-interval '5 seconds' OR c.finished_at IS NOT NULL
        OR (c.method::text,c.operation::text,c.content_digest::text) IS DISTINCT FROM (p_method,p_operation,p_digest)
        OR NOT service_key_holds(c.issuer,c.public_key)
        OR c.grant_id IS NOT NULL AND service_grant_refusal(g,org,c.caller) IS NOT NULL THEN
        -- Used up without a verified call.
        UPDATE service_call SET token_digest=NULL,finished_at=clock_timestamp() WHERE call_id=c.call_id;
        RETURN NULL;
    END IF;
    UPDATE service_call SET verified_at=clock_timestamp() WHERE call_id=c.call_id;
    RETURN jsonb_strip_nulls(jsonb_build_object('callId',c.call_id,'depth',c.depth,'organizationId',org,
        'callerPluginId',c.caller,'interface',c.interface,'major',c.major,'memberId',c.member_id,
        'grant',CASE WHEN c.grant_id IS NOT NULL THEN jsonb_build_object('grantId',g.grant_id,'revision',g.revision,
            'destinationId',g.destination_id,'direction',CASE WHEN c.caller=g.consumer THEN 'call' ELSE 'return' END) END));
END $$;

-- Whether a running call may go on. The Gateway compares the installations with the Registry.
CREATE FUNCTION service_call_check(p_call uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    c service_call%ROWTYPE;
    g service_grant%ROWTYPE;
    reason text;
BEGIN
    SELECT * INTO c FROM service_call WHERE call_id=p_call;
    IF NOT FOUND OR c.finished_at IS NOT NULL OR NOT service_key_holds(c.issuer,c.public_key) THEN
        RETURN '{"code":"CALL_DENIED"}';
    END IF;
    IF c.grant_id IS NULL THEN RETURN jsonb_build_object('callId',p_call); END IF;
    SELECT * INTO g FROM service_grant WHERE grant_id=c.grant_id;
    reason := service_grant_refusal(g,c.organization_id,c.caller);
    IF reason IS NOT NULL THEN RETURN jsonb_build_object('code',reason); END IF;
    RETURN jsonb_build_object('callId',p_call,'consumerInstallation',g.consumer_installation,
        'providerInstallation',g.provider_installation);
END $$;

-- The end of a call. REASON is null after an answer of the provider.
CREATE FUNCTION service_call_finish(p_call uuid, reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    c service_call%ROWTYPE;
BEGIN
    UPDATE service_call SET finished_at=clock_timestamp() WHERE call_id=p_call AND finished_at IS NULL RETURNING * INTO c;
    IF NOT FOUND THEN RETURN; END IF;
    UPDATE service_grant SET calls=calls+CASE WHEN reason IS NULL THEN 1 ELSE 0 END,
        last_success_at=CASE WHEN reason IS NULL THEN clock_timestamp() ELSE last_success_at END,
        last_failure_at=CASE WHEN reason IS NULL THEN last_failure_at ELSE clock_timestamp() END,
        last_failure_code=coalesce(reason,last_failure_code) WHERE grant_id=c.grant_id;
    IF reason IS NOT NULL AND c.token_digest IS NULL THEN
        PERFORM service_call_refuse(c.organization_id,c.caller,c.grant_id,reason);
    END IF;
END $$;

-- The stored state of grants in which WHO is one of the two sides, in the order asked. Any other is unknown.
CREATE FUNCTION service_grant_states(org text, who text, wanted uuid[]) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT coalesce(jsonb_agg(CASE WHEN g.grant_id IS NULL THEN jsonb_build_object('grantId',asked.id,'state','unknown')
        ELSE jsonb_build_object('grantId',asked.id,'state',service_grant_status(g),'revision',g.revision,
            'consumer',g.consumer,'provider',g.provider,'interface',g.interface,'major',g.major,
            'destinationId',g.destination_id,'directions',to_jsonb(g.directions),
            'consumerInstallation',g.consumer_installation,'providerInstallation',g.provider_installation) END
        ORDER BY asked.place),'[]'::jsonb)
    FROM unnest(wanted) WITH ORDINALITY asked(id,place)
    LEFT JOIN service_grant g ON g.grant_id=asked.id AND g.organization_id=org AND who IN (g.consumer,g.provider)
$$;

-- The grants for the workload whose question was admitted a moment ago as P_CALL.
CREATE FUNCTION service_question(p_call uuid, wanted uuid[]) RETURNS TABLE(issuer text, grants jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT c.issuer::text, service_grant_states(c.organization_id,c.caller,wanted) FROM service_call c
    WHERE c.call_id=p_call AND c.grant_id IS NULL AND c.finished_at IS NULL AND c.token_digest IS NULL
        AND c.created_at>clock_timestamp()-interval '30 seconds' AND service_key_holds(c.issuer,c.public_key)
$$;

REVOKE ALL ON service_grant,service_call,service_call_rate,service_event FROM PUBLIC,fp_authorization_runtime;
REVOKE ALL ON FUNCTION service_grant_status(service_grant),service_grant_view(service_grant),service_grants_lock(text),
    service_policy_holds(text,bigint,bigint),service_key_holds(text,text),service_call_count(text,text,integer),
    service_call_refuse(text,text,uuid,text),service_grant_refusal(service_grant,text,text),
    service_grants_lifecycle(text,text,text,bigint),
    service_grant_request(text,uuid,uuid,jsonb,bigint,bigint),
    service_grant_confirm(text,uuid,uuid,bigint,bigint,bigint,bigint,bigint),
    service_grant_withdraw(text,uuid,uuid,bigint,bigint,bigint),service_grant_list(text,text),
    service_call_admit(text,text,text,text,uuid,text,text,uuid,uuid),
    service_call_issue(uuid,text,text,integer,text,uuid,integer,bigint,bigint,bytea),
    service_call_verify(text,text,text,text,bytea,text,text,text),service_call_check(uuid),
    service_call_finish(uuid,text),service_grant_states(text,text,uuid[]),service_question(uuid,uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION service_grant_request(text,uuid,uuid,jsonb,bigint,bigint),
    service_grant_confirm(text,uuid,uuid,bigint,bigint,bigint,bigint,bigint),
    service_grant_withdraw(text,uuid,uuid,bigint,bigint,bigint),service_grant_list(text,text),
    service_call_admit(text,text,text,text,uuid,text,text,uuid,uuid),
    service_call_issue(uuid,text,text,integer,text,uuid,integer,bigint,bigint,bytea),
    service_call_verify(text,text,text,text,bytea,text,text,text),service_call_check(uuid),
    service_call_finish(uuid,text),service_question(uuid,uuid[]) TO fp_authorization_runtime;
