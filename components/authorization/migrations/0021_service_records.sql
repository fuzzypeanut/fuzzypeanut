-- What Audit gets about grants and refused calls, and the end of old records (PRD 0100).

-- When Audit refused this record itself, and with which status. It waits a day behind all others and is sent again.
ALTER TABLE service_event ADD COLUMN refused_at timestamptz, ADD COLUMN refusal integer;

CREATE FUNCTION service_events_waiting() RETURNS TABLE(event_id text, organization text, actor text, action text,
    outcome text, target text, occurred_at text, consumer text, provider text, code text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
    -- Of a refused call the caller is the actor. Its target is the caller itself if it named no grant of its own.
    SELECT e.event_id::text, e.organization_id::text,
        coalesce(e.actor::text, CASE WHEN e.action='fp.services.call' THEN e.consumer ELSE 'fp.authorization' END),
        e.action::text, CASE WHEN e.action='fp.services.call' THEN 'denied' ELSE 'success' END,
        coalesce(e.grant_id::text,e.consumer), to_char(e.occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        CASE WHEN e.action<>'fp.services.call' THEN e.consumer::text END, e.provider::text, e.code::text
    FROM service_event e WHERE e.delivered_at IS NULL AND (e.refused_at IS NULL OR e.refused_at<clock_timestamp()-interval '1 day')
    ORDER BY e.refused_at NULLS FIRST,e.occurred_at,e.event_id LIMIT 16
$$;

DROP INDEX service_event_waiting;
CREATE INDEX service_event_waiting ON service_event(refused_at NULLS FIRST,occurred_at,event_id) WHERE delivered_at IS NULL;

-- The number of records that are set aside now.
CREATE FUNCTION service_event_refused(wanted uuid, status integer) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
    UPDATE service_event SET refused_at=clock_timestamp(),refusal=status WHERE event_id=wanted AND delivered_at IS NULL;
    RETURN (SELECT count(*) FROM service_event WHERE delivered_at IS NULL AND refused_at IS NOT NULL);
END $$;

CREATE FUNCTION service_event_delivered(wanted uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
    UPDATE service_event SET delivered_at=clock_timestamp() WHERE event_id=wanted AND delivered_at IS NULL
$$;

-- One batch. The number tells whether another one may follow. A record that Audit does not have stays.
CREATE FUNCTION service_records_prune() RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    events integer;
    grants integer;
BEGIN
    DELETE FROM service_event WHERE event_id IN (SELECT event_id FROM service_event
        WHERE delivered_at<clock_timestamp()-interval '7 days' LIMIT 1000 FOR UPDATE SKIP LOCKED);
    GET DIAGNOSTICS events = ROW_COUNT;
    DELETE FROM service_grant WHERE grant_id IN (SELECT grant_id FROM service_grant
        WHERE state='withdrawn' AND withdrawn_at<clock_timestamp()-interval '90 days'
            OR state='requested' AND expires_at<clock_timestamp()-interval '30 days' LIMIT 1000 FOR UPDATE SKIP LOCKED);
    GET DIAGNOSTICS grants = ROW_COUNT;
    RETURN greatest(events,grants);
END $$;
CREATE INDEX service_event_delivered_at ON service_event(delivered_at) WHERE delivered_at IS NOT NULL;

-- As before, but a refusal names a grant only if the caller is one of its two sides. Otherwise a caller could make a
-- record for each ID that it invents.
CREATE OR REPLACE FUNCTION service_call_refuse(org text, who text, wanted uuid, reason text) RETURNS jsonb
LANGUAGE sql SET search_path=pg_catalog,public,pg_temp AS $$
    INSERT INTO service_event(organization_id,action,grant_id,consumer,code,minute)
        VALUES (org,'fp.services.call',(SELECT g.grant_id FROM service_grant g WHERE g.grant_id=wanted
            AND g.organization_id=org AND who IN (g.consumer,g.provider)),who,reason,date_trunc('minute',clock_timestamp()))
        ON CONFLICT DO NOTHING;
    SELECT jsonb_build_object('code',reason)
$$;

REVOKE ALL ON FUNCTION service_events_waiting(),service_event_delivered(uuid),service_event_refused(uuid,integer),service_records_prune() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION service_events_waiting(),service_event_delivered(uuid),service_event_refused(uuid,integer),service_records_prune()
    TO fp_authorization_runtime;
