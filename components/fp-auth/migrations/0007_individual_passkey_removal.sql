ALTER TABLE passkey_credential ADD COLUMN management_id uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE;
ALTER TABLE passkey_credential ADD COLUMN enrolled_at timestamptz;
ALTER TABLE passkey_credential ALTER COLUMN enrolled_at SET DEFAULT clock_timestamp();
