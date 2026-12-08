"""Exercise policy and audit HTTP interfaces with independent PostgreSQL stores."""
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import subprocess
import tempfile
from uuid import uuid4

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from fastapi.testclient import TestClient
import jwt
from sqlalchemy import text
from sqlalchemy.exc import ProgrammingError

from audit.app import create_app as audit_app, digest_event
from audit.database import engine as audit_engine
from authorization.app import create_app as authorization_app


def settings(directory, component, role):
    credential = Path("/fixture", f"{component}-{role}").read_text().strip()
    secret = directory / f"{component}-{role}"
    secret.write_text(f"postgresql+psycopg://fp_{component}_{role}:{credential}"
                      f"@postgres/fp_{component}?sslmode=verify-full&sslrootcert=/fixture/ca.crt")
    os.environ["FP_DATABASE_URL_FILE"] = str(secret)


def claims(key, audience, scope, **values):
    expires = int(datetime.now(timezone.utc).timestamp())
    body = {"iss": "operator", "aud": audience, "iat": expires, "nbf": expires,
            "exp": expires + (5 if audience == "fp.authorization" else 30), "jti": str(uuid4()), "scope": scope, **values}
    return {"Authorization": "Bearer " + jwt.encode(body, key, algorithm="EdDSA")}


def policy_suite(directory, key):
    settings(directory, "authorization", "migration")
    subprocess.run(["alembic", "upgrade", "head"], cwd="/authorization", check=True)
    subprocess.run(["alembic", "check"], cwd="/authorization", check=True)
    org, actor = "fixture-" + str(uuid4()), str(uuid4())
    action = "org.example.notes.read"
    resource = {"organizationId": org, "owner": "org.example.notes",
                "type": "org.example.notes.note", "id": "private-note", "capabilityVersion": "1.0.0"}
    document = {"organization": {"allow": [action]}, "members": {
        actor: {"groupIds": ["readers"], "scopes": {}}
    }, "groups": {"readers": {"allow": [action]}},
        "entitlements": [{"actorId": actor, "effect": "allow", "action": action, "resource": resource}]}
    source = directory / "policy.json"

    def install(revision):
        source.write_text(json.dumps(document))
        env = os.environ.copy()
        settings(directory, "authorization", "migration")
        subprocess.run(["python", "-m", "authorization.operator", org, str(revision), str(source)], check=True)
        os.environ.update(env)

    install(0)
    ceiling = directory / "ceiling.json"
    ceiling.write_text(json.dumps({"allow": [action]}))
    os.environ["FP_INSTALLATION_CEILING_FILE"] = str(ceiling)
    settings(directory, "authorization", "runtime")
    url = "/api/v1/authorization/check"
    payload = {"organizationId": org, "action": action, "resource": resource}

    def proof(**extra):
        values = {"sub": actor, "organization_id": org, "action": action,
                  "resource_owner": resource["owner"], "resource_id": resource["id"],
                  "resource_type": resource["type"], "capability_version": resource["capabilityVersion"],
                  **extra}
        return claims(key, "fp.authorization", "authorization:check", **values)

    with TestClient(authorization_app()) as client:
        assert client.post(url, json=payload).status_code == 401
        long_expiry = int(datetime.now(timezone.utc).timestamp()) + 30
        assert client.post(url, json=payload, headers=proof(exp=long_expiry)).status_code == 401
        assert client.post(url, json=payload, headers=proof(resource_id="other")).status_code == 403
        assert client.post(url, json=payload, headers=proof(sub=str(uuid4()))).json()["decision"] == "deny"
        bad = {**payload, "resource": {**resource, "organizationId": "other"}}
        assert client.post(url, json=bad, headers=proof()).json()["decision"] == "deny"
        assert client.post(url, json=payload, headers=proof()).json()["decision"] == "allow"
        document["groups"]["readers"]["deny"] = [action]
        install(1)
        result = client.post(url, json=payload, headers=proof())
        assert result.json()["decision"] == "deny" and result.json()["policyRevision"] == 2
    print("PASS authenticated policy decisions, tenant/actor isolation, exact delegation and immediate deny-wins update")


def audit_suite(directory, key):
    settings(directory, "audit", "migration")
    subprocess.run(["alembic", "upgrade", "head"], cwd="/audit", check=True)
    subprocess.run(["alembic", "check"], cwd="/audit", check=True)
    settings(directory, "audit", "runtime")
    org, actor = "fixture-" + str(uuid4()), str(uuid4())
    url = "/api/v1/audit/records"
    event = {"id": str(uuid4()), "organizationId": org, "actorId": actor, "action": "test.audit",
             "outcome": "success", "target": str(uuid4()), "occurredAt": datetime.now(timezone.utc).isoformat(),
             "requestId": str(uuid4())}
    write = claims(key, "fp.audit", "audit:write", sub=actor, organization_id=org,
                   action=event["action"], target=event["target"], event_id=event["id"])
    read = claims(key, "fp.audit", "audit:read", sub=actor, organization_id=org)
    with TestClient(audit_app()) as client:
        assert client.post(url, json=event, headers=read).status_code == 401
        assert client.post(url, json={**event, "target": "forged"}, headers=write).status_code == 403
        assert client.post(url, json={**event, "rawPassword": "fixture"}, headers=write).status_code == 400
        assert client.post(url, json=event, headers=write).status_code == 201
        assert client.post(url, json=event, headers=write).status_code == 200
        assert client.post(url, json={**event, "outcome": "failure"}, headers=write).status_code == 409
        assert client.get(url, params={"organizationId": "other"}, headers=read).status_code == 403
        assert client.get(url, params={"organizationId": org}, headers=read).json()["items"][0]["id"] == event["id"]
    database = audit_engine()
    with database.connect() as db:
        row = db.execute(text("SELECT * FROM audit_record WHERE organization = :org"), {"org": org}).one()
        assert row.digest == digest_event(bytes(32), org, row.sequence, row.issuer, row.payload)
        for clause in ("UPDATE audit_record SET sequence = 99", "DELETE FROM audit_record", "TRUNCATE audit_record"):
            try:
                db.execute(text(clause))
            except ProgrammingError:
                db.rollback()
            else:
                raise AssertionError("Runtime role modified the audit ledger")
    database.dispose()
    print("PASS audit scope, metadata validation, replay, chain digest and read/update/delete isolation")


def main():
    with tempfile.TemporaryDirectory() as temporary:
        directory = Path(temporary)
        key = Ed25519PrivateKey.generate()
        public = directory / "operator.pub"
        public.write_bytes(key.public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo))
        trust = directory / "trust.json"
        trust.write_text(json.dumps({"operator": {"public_key_file": str(public),
                        "scopes": ["authorization:check", "audit:write", "audit:read"]}}))
        os.environ["FP_WORKLOAD_TRUST_FILE"] = str(trust)
        policy_suite(directory, key)
        audit_suite(directory, key)


if __name__ == "__main__":
    main()
