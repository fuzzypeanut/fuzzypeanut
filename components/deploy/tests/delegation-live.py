"""Exercise live deployed workload credentials and the native-to-policy path."""
from base64 import urlsafe_b64encode
import json
import os
from pathlib import Path
import ssl
import time
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from uuid import uuid4
from cryptography.hazmat.primitives.serialization import load_pem_private_key

ca = ssl.create_default_context(cafile="/fixture/ca.crt")
actor = os.environ["FP_TEST_ACTOR"]
organization = os.environ["FP_TEST_ORGANIZATION"]
origin = "https://fixture.example"
prefix = os.environ.get("FP_TEST_SERVICE_PREFIX", "")
key = load_pem_private_key(Path("/fixture/edge-proof.key").read_bytes(), None)


def invoke(service, path, body, **headers):
    request = Request(f"https://{prefix}{service}:8443{path}", data=json.dumps(body).encode(),
                      headers={"Content-Type": "application/json", **headers})
    try:
        with urlopen(request, context=ca, timeout=5) as response:
            return response.status, response.headers, json.load(response) if response.status != 204 else None
    except HTTPError as error:
        return error.status, error.headers, json.load(error)


def signed(scope, issuer="edge"):
    now = int(time.time())
    fields = {"iss": issuer, "aud": "fp.identity", "sub": "edge", "iat": now, "nbf": now, "exp": now+5,
              "jti": str(uuid4()), "scope": scope}
    header = b'{"alg":"EdDSA","typ":"JWT"}'
    message = b".".join(urlsafe_b64encode(part).rstrip(b"=") for part in (header, json.dumps(fields).encode()))
    return "Bearer " + (message + b"." + urlsafe_b64encode(key.sign(message)).rstrip(b"=")).decode()


recovery = Path("/fixture/recovery")
recovery_request = {
    "login": "deployed-recovery", "password": (recovery/"password").read_text().strip(),
    "code": (recovery/"codes").read_text().splitlines()[0]}
for attempt in range(20):
    try:
        status, headers, payload = invoke("fp-auth", "/api/v1/auth/local/recover", recovery_request, Origin=origin)
        break
    except URLError as error:
        if not isinstance(error.reason, ConnectionRefusedError) or attempt == 19:
            raise
        time.sleep(.25)
assert status == 200 and payload["actorId"] == actor, (status, payload)
handle = headers["Set-Cookie"].split(";", 1)[0].split("=", 1)[1]
command = {"handle": handle, "organizationId": organization, "action": "contacts.read",
           "resourceOwner": "fp.contacts", "resourceType": "contacts.entry",
           "resourceId": "deployed-object", "capabilityVersion": "1.0.0"}
delegate = "/internal/v1/identity/delegations"
assert invoke("identity", delegate, command, Authorization=signed("identity:delegate", "unapproved"))[0] == 401
assert invoke("identity", delegate, command, Authorization=signed("identity:inspect"))[0] == 401
status, _, proof = invoke("identity", delegate, command, Authorization=signed("identity:delegate"))
assert status == 200, (status, proof)
resource = {"organizationId":organization, "owner":"fp.contacts","type":"contacts.entry",
            "id":"deployed-object","capabilityVersion":"1.0.0"}
check = "/api/v1/authorization/check"
request = {"organizationId":organization,"action":"contacts.read","resource":resource}
status, _, result = invoke("authorization", check, request, Authorization="Bearer " + proof["proof"])
assert status == 200 and result["decision"] == "allow"
assert invoke("authorization", check, {**request,"resource":{**resource,"id":"another"}},
              Authorization="Bearer " + proof["proof"])[0] == 403
started = time.monotonic()
assert invoke("identity", "/internal/v1/identity/sessions/revoke", {"handle":handle},
              Authorization=signed("identity:revoke"))[0] == 204
assert invoke("identity", delegate, command, Authorization=signed("identity:delegate"))[0] == 401
while invoke("authorization", check, request, Authorization="Bearer " + proof["proof"])[0] == 200:
    assert time.monotonic() - started < 5
    time.sleep(.02)
elapsed = time.monotonic()-started
assert elapsed < 5
assert invoke("authorization", check, request, Authorization="Bearer " + proof["proof"])[0] == 401
print(f"PASS deployed native recovery to authorized workload delegation; wrong signer and scope rejected; prior grant denied within {elapsed:.3f}s of revocation request")
