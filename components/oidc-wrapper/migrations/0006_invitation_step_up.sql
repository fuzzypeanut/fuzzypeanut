-- PRD 0041: a flow may accept an invitation (the hex SHA-256 of its token) or carry an administrator step-up command
-- for the initiating session. Neither combines with another session-bound flow kind.
ALTER TABLE authentication_flow ADD COLUMN invitation_digest varchar(64) CHECK (invitation_digest ~ '^[0-9a-f]{64}$');
ALTER TABLE authentication_flow ADD COLUMN step_up varchar(512);
ALTER TABLE authentication_flow ADD CHECK (invitation_digest IS NULL OR (link_session_digest IS NULL AND step_up IS NULL));
ALTER TABLE authentication_flow ADD CHECK (step_up IS NULL
    OR (link_session_digest IS NOT NULL AND NOT unlink AND NOT test_sign_in AND NOT migrate));
