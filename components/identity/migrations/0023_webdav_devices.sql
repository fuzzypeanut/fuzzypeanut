-- PRD 0048: connected-device credentials for Files WebDAV, kept apart from CardDAV and CalDAV credentials.
ALTER TABLE device_credential DROP CONSTRAINT device_credential_protocol_check;
ALTER TABLE device_credential ADD CONSTRAINT device_credential_protocol_check CHECK (protocol IN ('carddav','caldav','webdav'));
