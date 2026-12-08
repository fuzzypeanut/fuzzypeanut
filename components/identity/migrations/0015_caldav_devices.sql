ALTER TABLE device_credential DROP CONSTRAINT device_credential_protocol_check;
ALTER TABLE device_credential ADD CONSTRAINT device_credential_protocol_check CHECK (protocol IN ('carddav','caldav'));
