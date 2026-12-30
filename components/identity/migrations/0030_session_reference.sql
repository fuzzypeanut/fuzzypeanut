-- PRD 0100: a delegation names the session it came from, so that a call to another application on the member's behalf
-- can read that session again. The reference is random and follows from nothing. No endpoint accepts it as a credential.
ALTER TABLE platform_session ADD COLUMN session_ref uuid NOT NULL DEFAULT gen_random_uuid();
CREATE UNIQUE INDEX platform_session_reference ON platform_session(session_ref);
