ALTER TABLE authentication_flow ADD COLUMN unlink boolean NOT NULL DEFAULT false;
ALTER TABLE authentication_flow ADD CHECK (NOT unlink OR link_session_digest IS NOT NULL);
