ALTER TABLE canonical_user ADD COLUMN session_generation bigint NOT NULL DEFAULT 0;
ALTER TABLE platform_session ADD COLUMN account_generation bigint NOT NULL DEFAULT 0;

-- Sessions issued before this migration must stay invalid for suspended accounts.
UPDATE canonical_user SET session_generation = 1 WHERE NOT enabled;
