-- PRD 0018: actor and action filters on scoped Audit reads and exports.
CREATE INDEX audit_record_actor ON audit_record (organization, (payload->>'actorId'), sequence);
CREATE INDEX audit_record_action ON audit_record (organization, (payload->>'action'), sequence);
