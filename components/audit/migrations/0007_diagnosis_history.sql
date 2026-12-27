-- Member history is a projection of the retained ledger. Purge and expiry
-- remove the index entries in the same transaction as the source records.
CREATE INDEX audit_diagnosis_history ON audit_record (organization, (payload->>'target'), sequence DESC)
    WHERE payload->>'action' = 'settings.diagnosis' AND payload ? 'applicationId';
