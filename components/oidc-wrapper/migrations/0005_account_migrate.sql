ALTER TABLE authentication_flow ADD COLUMN migrate boolean NOT NULL DEFAULT false;
ALTER TABLE authentication_flow ADD CHECK (NOT migrate OR (link_session_digest IS NOT NULL AND NOT unlink AND NOT test_sign_in));
