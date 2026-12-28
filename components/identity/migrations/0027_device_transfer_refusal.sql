-- PRD 0061: an open transfer whose credential is refused when the Gateway asks again. A confirmed recheck is no new use.
ALTER TABLE device_credential_event DROP CONSTRAINT device_credential_event_action_check;
ALTER TABLE device_credential_event ADD CONSTRAINT device_credential_event_action_check
    CHECK (action IN ('issue','use','revoke','refuse'));
