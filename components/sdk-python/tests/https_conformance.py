"""Run explicitly against the shared disposable HTTPS fixture."""
from dataclasses import replace
import json
import os
from pathlib import Path

from fuzzypeanut_sdk import ApiError, AuthorizationCheck, Client, ResourceReference

fixture = json.loads(Path("/work/contracts/shell/sdk-fixtures.json").read_text())
client = Client(os.environ["FP_SDK_TEST_ORIGIN"], lambda: "fixture-proof", cafile=os.environ["FP_SDK_TEST_CA"])
page = client.request("/api/v1/fixture/page?cursor=opaque%2Bpage%3D%2F")
assert page == {"items": [fixture["resource"]], "nextCursor": "successor"}
result = client.request("/api/v1/fixture/mutation", method="POST", body=fixture["request"], idempotency_key="sdk-fixture")
assert result == {"decision": "allow"}
for case, expected in (("deny", 403), ("redirect", 307)):
    try:
        client.request(f"/api/v1/fixture/{case}")
    except ApiError as error:
        assert (error.status, error.code, error.request_id) == (expected, "ACCESS_DENIED", "fixture-request")
    else:
        raise AssertionError(f"{case} unexpectedly succeeded")
print("PASS Python HTTPS cursor, mutation, idempotency, error envelope and redirect denial")

resource = ResourceReference(**fixture["resource"])
check = AuthorizationCheck(resource.organizationId, fixture["request"]["action"], resource)
decision = client.check_authorization(check)
assert (decision.decision, decision.policyRevision) == ("allow", 7)
assert client.authorization(check.action, resource)
denied = replace(check, action="org.example.contacts.denied")
assert client.check_authorization(denied).decision == "deny"
assert not client.authorization(denied.action, resource)
try:
    client.check_authorization(replace(check, action="org.example.contacts.malformed"))
except ValueError:
    pass
else:
    raise AssertionError("Invalid policy revision was accepted")
unauthorized = Client(os.environ["FP_SDK_TEST_ORIGIN"], lambda: "invalid-proof", cafile=os.environ["FP_SDK_TEST_CA"])
try:
    unauthorized.check_authorization(check)
except ApiError as error:
    assert error.status == 403 and error.request_id == "fixture-request"
else:
    raise AssertionError("Invalid scoped proof was accepted")
print("PASS generated Python workload authorization, malformed decision and denied proof")
