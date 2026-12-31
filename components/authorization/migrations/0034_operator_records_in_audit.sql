-- PRD 0102 with PRD 0100: Audit also receives what the installer changed (policy_operator_journal, 0029), by the delivery
-- of 0021. Rows without an event_id are not for Audit. The journal is the operators' record: nothing deletes from it.
ALTER TABLE policy_operator_journal ADD COLUMN delivered_at timestamptz, ADD COLUMN refused_at timestamptz,
    ADD COLUMN refusal integer;
CREATE INDEX policy_operator_journal_waiting ON policy_operator_journal(refused_at NULLS FIRST,occurred_at,event_id)
    WHERE event_id IS NOT NULL AND delivered_at IS NULL;

CREATE OR REPLACE FUNCTION service_events_waiting() RETURNS TABLE(event_id text, organization text, actor text, action text,
    outcome text, target text, occurred_at text, consumer text, provider text, code text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT w.id::text,w.organization,w.actor,w.action,w.outcome,w.target,
        to_char(w.happened AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),w.consumer,w.provider,w.code
    FROM (
        -- Of a refused call the caller is the actor. Its target is the caller itself if it named no grant of its own.
        (SELECT e.event_id AS id,e.organization_id::text AS organization,coalesce(e.actor::text,
                CASE WHEN e.action='fp.services.call' THEN e.consumer ELSE 'fp.authorization' END) AS actor,
            e.action::text AS action,CASE WHEN e.action='fp.services.call' THEN 'denied' ELSE 'success' END AS outcome,
            coalesce(e.grant_id::text,e.consumer) AS target,e.occurred_at AS happened,
            CASE WHEN e.action<>'fp.services.call' THEN e.consumer::text END AS consumer,e.provider::text AS provider,
            e.code::text AS code,e.refused_at AS refused
        FROM service_event e WHERE e.delivered_at IS NULL
            AND (e.refused_at IS NULL OR e.refused_at<clock_timestamp()-interval '1 day')
        ORDER BY e.refused_at NULLS FIRST,e.occurred_at,e.event_id LIMIT 16)
        UNION ALL
        -- The changed permissions stay here: Audit takes only the action and the plugin.
        (SELECT j.event_id,j.organization_id::text,j.actor::text,j.detail->>'action','success',j.detail->>'target',
            j.occurred_at,NULL,NULL,NULL,j.refused_at
        FROM policy_operator_journal j WHERE j.event_id IS NOT NULL AND j.delivered_at IS NULL
            AND (j.refused_at IS NULL OR j.refused_at<clock_timestamp()-interval '1 day')
        ORDER BY j.refused_at NULLS FIRST,j.occurred_at,j.event_id LIMIT 16)) w
    ORDER BY w.refused NULLS FIRST,w.happened,w.id LIMIT 16
$$;

CREATE OR REPLACE FUNCTION service_event_refused(wanted uuid, status integer) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
    UPDATE service_event SET refused_at=clock_timestamp(),refusal=status WHERE event_id=wanted AND delivered_at IS NULL;
    UPDATE policy_operator_journal SET refused_at=clock_timestamp(),refusal=status
        WHERE event_id=wanted AND delivered_at IS NULL;
    RETURN (SELECT count(*) FROM service_event WHERE delivered_at IS NULL AND refused_at IS NOT NULL)
        +(SELECT count(*) FROM policy_operator_journal
            WHERE event_id IS NOT NULL AND delivered_at IS NULL AND refused_at IS NOT NULL);
END $$;

CREATE OR REPLACE FUNCTION service_event_delivered(wanted uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
    UPDATE service_event SET delivered_at=clock_timestamp() WHERE event_id=wanted AND delivered_at IS NULL;
    UPDATE policy_operator_journal SET delivered_at=clock_timestamp() WHERE event_id=wanted AND delivered_at IS NULL
$$;
