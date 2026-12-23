-- A single row is also the serialization point for server locks and organization writes.
CREATE TABLE server_appearance (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    revision bigint NOT NULL CHECK (revision BETWEEN 0 AND 9007199254740991),
    appearance jsonb CHECK (appearance IS NULL OR (
        jsonb_typeof(appearance) = 'object' AND
        jsonb_typeof(appearance->'branding') IS NOT DISTINCT FROM 'object' AND
        jsonb_typeof(appearance->'allowOverrides') IS NOT DISTINCT FROM 'boolean'
    ))
);
INSERT INTO server_appearance (revision) VALUES (0);
CREATE TABLE server_appearance_receipt (
    organization_id varchar(128) NOT NULL,
    actor uuid NOT NULL,
    request_id uuid NOT NULL,
    appearance jsonb,
    expected_revision bigint NOT NULL,
    revision bigint UNIQUE NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, actor, request_id)
);
REVOKE ALL ON server_appearance, server_appearance_receipt FROM PUBLIC, fp_authorization_runtime;
GRANT SELECT ON server_appearance TO fp_authorization_runtime;

CREATE FUNCTION update_server_appearance(org text, who uuid, request uuid, proposed jsonb,
    expected bigint, deadline bigint, checked bigint)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    current_revision bigint;
    recorded server_appearance_receipt%ROWTYPE;
BEGIN
    SELECT revision INTO STRICT current_revision FROM server_appearance FOR UPDATE;
    -- The service checks the trusted installation, ceilings and all scopes.
    -- Bind even a direct function call to a live exact grant in that checked policy revision.
    PERFORM 1 FROM organization_policy
        WHERE organization_id = org AND revision = checked AND snapshot->'members' ? who::text
          AND (SELECT bool_and(rule->>'effect' = 'allow')
               FROM jsonb_array_elements(snapshot->'entitlements') AS rule
               WHERE rule->>'actorId' = who::text AND rule->>'action' = 'platform.settings.server.manage'
                 AND rule->'resource' = jsonb_build_object('organizationId', org, 'owner', 'fp.authorization',
                    'type', 'platform.organization', 'id', org, 'capabilityVersion', '1.0.0'))
        FOR SHARE;
    IF NOT FOUND OR deadline IS NULL OR clock_timestamp() >= to_timestamp(deadline) THEN RETURN NULL; END IF;
    SELECT * INTO recorded FROM server_appearance_receipt
        WHERE organization_id = org AND actor = who AND request_id = request;
    IF FOUND THEN
        IF recorded.appearance IS NOT DISTINCT FROM proposed AND recorded.expected_revision = expected THEN
            RETURN recorded.revision;
        END IF;
        RETURN NULL;
    END IF;
    IF current_revision IS DISTINCT FROM expected THEN RETURN NULL; END IF;
    UPDATE server_appearance SET appearance = proposed, revision = revision + 1
        RETURNING revision INTO current_revision;
    INSERT INTO server_appearance_receipt (organization_id, actor, request_id, appearance, expected_revision, revision)
        VALUES (org, who, request, proposed, expected, current_revision);
    RETURN current_revision;
END;
$$;
REVOKE ALL ON FUNCTION update_server_appearance(text,uuid,uuid,jsonb,bigint,bigint,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION update_server_appearance(text,uuid,uuid,jsonb,bigint,bigint,bigint) TO fp_authorization_runtime;

-- Keep the original transaction, including its permission revision check and exact receipt replay.
ALTER FUNCTION update_organization_appearance(text,uuid,uuid,jsonb,bigint,bigint,bigint)
    RENAME TO update_unlocked_organization_appearance;
REVOKE ALL ON FUNCTION update_unlocked_organization_appearance(text,uuid,uuid,jsonb,bigint,bigint,bigint)
    FROM PUBLIC, fp_authorization_runtime;
CREATE FUNCTION update_organization_appearance(org text, who uuid, request uuid, branding jsonb,
    expected bigint, deadline bigint, checked bigint)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    server_policy jsonb;
BEGIN
    SELECT appearance INTO STRICT server_policy FROM server_appearance FOR SHARE;
    IF server_policy->'allowOverrides' = 'false'::jsonb AND NOT EXISTS (
        SELECT 1 FROM organization_appearance_receipt
            WHERE organization_id = org AND actor = who AND request_id = request
    ) THEN RETURN NULL; END IF;
    RETURN update_unlocked_organization_appearance(org, who, request, branding, expected, deadline, checked);
END;
$$;
REVOKE ALL ON FUNCTION update_organization_appearance(text,uuid,uuid,jsonb,bigint,bigint,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION update_organization_appearance(text,uuid,uuid,jsonb,bigint,bigint,bigint) TO fp_authorization_runtime;
