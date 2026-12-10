-- PRD 0008: admission of an account that completed an organization invitation, delivered by Identity on behalf of
-- the administrator who issued it. The caller has already checked, at policy revision `checked`, that the inviter
-- holds platform.organizations.members.add. The account joins as a plain member with no scopes or groups. The
-- receipt (organization, inviter, invitation) makes delivery idempotent; an account that is already a member is
-- admitted without a change.
--   admitted  the member is present (revision is the committed or current revision)
--   denied    the request conflicts with an earlier one, names the inviter, or the organization is full
--   stale     the policy changed after the permission check; the caller retries
CREATE FUNCTION admit_invited_member(org text, inviter uuid, request uuid, target uuid, deadline bigint, checked bigint)
RETURNS TABLE (outcome text, revision bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    current_revision bigint;
    policy jsonb;
    recorded member_addition_receipt%ROWTYPE;
BEGIN
    IF inviter = target THEN RETURN QUERY SELECT 'denied'::text, NULL::bigint; RETURN; END IF;
    IF clock_timestamp() >= to_timestamp(deadline) THEN RETURN QUERY SELECT 'stale'::text, NULL::bigint; RETURN; END IF;
    SELECT p.revision, p.snapshot INTO current_revision, policy
        FROM organization_policy p WHERE p.organization_id = org FOR UPDATE;
    IF NOT FOUND THEN RETURN QUERY SELECT 'denied'::text, NULL::bigint; RETURN; END IF;
    IF current_revision <> checked OR clock_timestamp() >= to_timestamp(deadline) THEN
        RETURN QUERY SELECT 'stale'::text, NULL::bigint; RETURN;
    END IF;
    SELECT * INTO recorded FROM member_addition_receipt r
        WHERE r.organization_id = org AND r.actor = inviter AND r.request_id = request;
    IF FOUND THEN
        IF recorded.member = target THEN RETURN QUERY SELECT 'admitted'::text, recorded.revision; RETURN; END IF;
        RETURN QUERY SELECT 'denied'::text, NULL::bigint; RETURN;
    END IF;
    IF NOT (policy->'members') ? target::text THEN
        IF (SELECT count(*) FROM jsonb_object_keys(policy->'members')) >= 5000 THEN
            RETURN QUERY SELECT 'denied'::text, NULL::bigint; RETURN;
        END IF;
        UPDATE organization_policy p
            SET snapshot = jsonb_set(policy, ARRAY['members',target::text], '{"scopes":{},"groupIds":[]}'),
                revision = p.revision + 1
            WHERE p.organization_id = org RETURNING p.revision INTO current_revision;
        INSERT INTO policy_operator_journal(organization_id, revision, actor)
            VALUES (org, current_revision, inviter::text);
    END IF;
    INSERT INTO member_addition_receipt VALUES (org, inviter, request, target, checked, current_revision);
    RETURN QUERY SELECT 'admitted'::text, current_revision;
END;
$$;
REVOKE ALL ON FUNCTION admit_invited_member(text,uuid,uuid,uuid,bigint,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admit_invited_member(text,uuid,uuid,uuid,bigint,bigint) TO fp_authorization_runtime;
