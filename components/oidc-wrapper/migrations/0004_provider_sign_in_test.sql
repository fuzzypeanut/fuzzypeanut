ALTER TABLE authentication_flow ADD COLUMN test_sign_in boolean NOT NULL DEFAULT false;
ALTER TABLE authentication_flow ADD CHECK (NOT test_sign_in OR (link_session_digest IS NOT NULL AND NOT unlink));
