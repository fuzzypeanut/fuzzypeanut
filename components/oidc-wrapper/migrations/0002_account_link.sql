ALTER TABLE authentication_flow ADD COLUMN link_session_digest varchar(64)
    CHECK (link_session_digest ~ '^[0-9a-f]{64}$');
