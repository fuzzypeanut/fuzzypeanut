"""Run explicitly against the shared disposable HTTPS fixture."""
from dataclasses import replace
import json
import os
from pathlib import Path

from fuzzypeanut_sdk import ApiError, AuthorizationCheck, Client, DiagnosisGroupAccessCheck, ResourceReference, SettingsPermissionCheck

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
settings = SettingsPermissionCheck(check, "server")
assert client.check_settings_permission(settings).decision == "deny"
try:
    client.check_settings_permission(replace(settings, permission="organization"))
except ValueError:
    pass
else:
    raise AssertionError("Accepted settings allow without a valid policy revision")
diagnose = replace(settings, permission="diagnose", memberId="ad15e5ce-660e-46d2-904b-2cc520acbde3")
assert client.check_settings_permission(diagnose).decision == "allow"
grant = DiagnosisGroupAccessCheck(check=diagnose.check, memberId=diagnose.memberId, groupIds=["family", "guests"])
access = client.check_diagnosis_group_access(grant)
assert (access.decision, access.policyRevision) == ("allow", 8)
print("PASS Python settings permissions, diagnostic target and invalid revision")
denied = replace(check, action="org.fuzzypeanut.contacts.denied")
assert client.check_authorization(denied).decision == "deny"
assert not client.authorization(denied.action, resource)
try:
    client.check_authorization(replace(check, action="org.fuzzypeanut.contacts.malformed"))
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

from fuzzypeanut_sdk import AccessHoldCheck, ApplicationAccessCheck, DataMarkQuestion, GroupMembershipCheck, OfficeResources, office_resources, pages

for case in fixture["errorCases"]:
    try:
        client.request(f"/api/v1/fixture/error/{case['name']}", method=case["method"],
                       body={} if case["method"] != "GET" else None)
    except ApiError as error:
        assert {"status": error.status, "code": error.code, "requestId": error.request_id} == case["expected"], case
    else:
        raise AssertionError(f"{case['name']} unexpectedly succeeded")
print(f"PASS Python HTTPS error envelope parity ({len(fixture['errorCases'])} cases)")

membership = client.check_current_group_membership(GroupMembershipCheck(check, ["family", "guests"]))
assert (membership.matchedGroupIds, membership.policyRevision) == (["family"], 7)
access = client.check_application_access(ApplicationAccessCheck(
    "plain", "org.example.use", "main", "1.0.0",
    ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000010"]))
assert (access.allowedMemberIds, access.policyRevision) == (["00000000-0000-4000-8000-000000000001"], 3)
capitals = ["AD15E5CE-660E-46D2-904B-2CC520ACBDE3"]
assert client.check_application_access(ApplicationAccessCheck("plain", "org.example.use", "main", "1.0.0", capitals)).allowedMemberIds == capitals
try:
    client.check_application_access(ApplicationAccessCheck("foreign", "org.example.use", "main", "1.0.0",
                                                           ["00000000-0000-4000-8000-000000000001"]))
except ValueError:
    pass
else:
    raise AssertionError("An answer about somebody else was accepted")
people = [capitals[0], "00000000-0000-4000-8000-000000000010"]
holds = client.open_access_holds(ApplicationAccessCheck("plain", "org.example.use", "main", "1.0.0", people)).holds
assert [(hold.memberId, hold.holdId) for hold in holds] == [(people[0], people[0].lower())]
states = client.check_access_holds(AccessHoldCheck("plain", people)).holds
assert [(hold.holdId, hold.state) for hold in states] == [(people[0], "standing"), (people[1], "ended")]
assert client.read_data_mark(DataMarkQuestion("plain")).dataMark == "0a" * 32
for ask in (lambda: client.open_access_holds(ApplicationAccessCheck("foreign", "org.example.use", "main", "1.0.0", people)),
            lambda: client.check_access_holds(AccessHoldCheck("foreign", people)),
            lambda: client.read_data_mark(DataMarkQuestion("foreign"))):
    try:
        ask()
    except ValueError:
        pass
    else:
        raise AssertionError("An answer that does not fit the question was accepted")
print("PASS Python holds on access and the installation's mark")
office = OfficeResources(client, "/api/v1/plugins/org.fuzzypeanut.documents")
paged = fixture["cursorCases"][0]
ids = [item.reference.id for item in pages(lambda cursor: office.list_office_resources(after=cursor, limit=2))]
assert ids == paged["ids"], ids
key = fixture["idempotencyCases"]["key"]
created = office.create_office_resource(idempotency_key=key, body=office_resources.CreateOfficeResourceRequest("Budget"))
assert created.to_wire() == fixture["officeResource"]
assert office.create_office_resource(idempotency_key=key,
                                     body=office_resources.CreateOfficeResourceRequest("Budget")) == created
try:
    office.create_office_resource(idempotency_key=key, body=office_resources.CreateOfficeResourceRequest("Other"))
except ApiError as error:
    expected = fixture["idempotencyCases"]["replayConflict"]["expected"]
    assert {"status": error.status, "code": error.code, "requestId": error.request_id} == expected
else:
    raise AssertionError("A reused Idempotency-Key with another request was accepted")
print("PASS generated Python group membership, office cursor pages and idempotent mutation replay")
