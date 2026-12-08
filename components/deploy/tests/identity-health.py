"""Probe the four default foundation services on their private TLS endpoints."""
import json
import os
import ssl
import time
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

SERVICES = ("identity", "fp-auth", "authorization", "audit")
PREFIX = os.environ.get("FP_TEST_SERVICE_PREFIX", "")
CA = "/fixture/ca.crt"


def call(service, path, data=None, context=None, authorization=None):
    headers = {"Content-Type": "application/json"}
    if authorization:
        headers["Authorization"] = authorization
    request = Request(f"https://{PREFIX}{service}:8443{path}", data=data,
                      headers=headers)
    try:
        with urlopen(request, context=context or ssl.create_default_context(cafile=CA), timeout=5) as response:
            return response.status, json.load(response)
    except HTTPError as error:
        return error.status, json.load(error)


def verify_database_dependency(unavailable):
    from base64 import urlsafe_b64encode
    from pathlib import Path
    from uuid import uuid4
    from cryptography.hazmat.primitives.serialization import load_pem_private_key

    action, organization = "contacts.read", "fixture"
    resource = {"organizationId": organization, "owner": "fp.contacts", "type": "contacts.entry",
                "id": "fixture-id", "capabilityVersion": "1.0.0"}
    now = int(time.time())
    claims = {"iss": "fixture", "aud": "fp.authorization", "sub": str(uuid4()), "iat": now, "nbf": now,
              "exp": now + 5, "jti": str(uuid4()), "scope": "authorization:check",
              "organization_id": organization, "action": action, "resource_owner": resource["owner"],
              "resource_type": resource["type"], "resource_id": resource["id"],
              "capability_version": resource["capabilityVersion"]}
    signing_key = load_pem_private_key(Path("/fixture/live-proof.key").read_bytes(), None)
    content = b".".join(urlsafe_b64encode(value).rstrip(b"=") for value in (
        b'{"alg":"EdDSA","typ":"JWT"}', json.dumps(claims).encode()))
    token = (content + b"." + urlsafe_b64encode(signing_key.sign(content)).rstrip(b"=")).decode()
    body = json.dumps({"organizationId": organization, "action": action, "resource": resource}).encode()
    code, reply = call("authorization", "/api/v1/authorization/check", body, authorization="Bearer " + token)
    if unavailable:
        assert code == 503 and reply["code"] == "POLICY_UNAVAILABLE", (code, reply)
        print("PASS signed authorization request fails closed during PostgreSQL outage")
    else:
        assert code == 200 and reply["decision"] == "deny", (code, reply)
        print("PASS signed authorization request receives live policy denial")


if os.environ.get("FP_TEST_DATABASE_UNAVAILABLE") in ("0", "1"):
    verify_database_dependency(os.environ["FP_TEST_DATABASE_UNAVAILABLE"] == "1")
    raise SystemExit(0)


for service in SERVICES:
    for _ in range(40):
        try:
            if call(service, "/health/ready") == (200, {"status": "ready"}):
                break
        except (OSError, URLError):
            pass
        time.sleep(.25)
    else:
        raise AssertionError(f"{service} did not become ready")
    try:
        call(service, "/health/ready", context=ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT))
    except URLError as error:
        assert isinstance(error.reason, ssl.SSLCertVerificationError)
    else:
        raise AssertionError(f"{service} accepted an untrusted certificate")

assert call("identity", "/internal/v1/identity/sessions", b"{}")[0] == 401
assert call("fp-auth", "/api/v1/auth/local/login", b"{}")[0] == 403
assert call("authorization", "/api/v1/authorization/check", b"{}")[0] == 401
assert call("audit", "/api/v1/audit/records?organizationId=fixture")[0] == 401
print("PASS four ready private HTTPS services, untrusted certificates rejected and unauthenticated routes denied")
