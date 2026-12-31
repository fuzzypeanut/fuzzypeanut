import json
from pathlib import Path
import unittest
from unittest.mock import patch

from fuzzypeanut_sdk import (
    ApiError, AuthorizationCheck, CapabilityAvailability, CapabilityStatus, Client, EventEnvelope,
    GroupMembershipCheck, OfficeResources, ResourceReference, allows_optional_contribution, api_error,
    is_canonical_api_path, page_limit, pages,
)
from fuzzypeanut_sdk import authorization, office_resources, recipient_discovery


FIXTURE = json.loads(
    (Path(__file__).resolve().parents[3] / "contracts/shell/sdk-fixtures.json").read_text()
)


class WireContract(unittest.TestCase):
    def test_event_envelope_round_trip(self):
        for event in FIXTURE["eventEnvelopes"]:
            fields = dict(event)
            if "resource" in fields:
                fields["resource"] = ResourceReference(**fields["resource"])
            self.assertEqual(EventEnvelope(**fields).to_wire(),event)

    def test_scoped_authorization(self):
        client = Client("https://platform.example", lambda: "fixture-proof", cafile=None)
        reference = ResourceReference(**FIXTURE["resource"])
        with patch.object(client, "request", return_value={"decision": "allow", "policyRevision": 1,
                                                       "validUntil": "2026-01-01T00:00:00Z"}) as request:
            self.assertTrue(client.authorization(FIXTURE["request"]["action"], reference))
            request.assert_called_once_with("/api/v1/authorization/check", method="POST",
                                            body=FIXTURE["request"])

    def test_invalid_paths_are_rejected_before_credentials(self):
        def unavailable_proof():
            self.fail("The request attempted to use credentials")

        client = Client("https://platform.example", unavailable_proof, cafile=None)
        for path in FIXTURE["validApiPaths"]:
            self.assertTrue(is_canonical_api_path(path), repr(path))
        for path in FIXTURE["invalidApiPaths"]:
            with self.subTest(path=path), self.assertRaises(ValueError):
                client.request(path)

    def test_capability_paths(self):
        from fuzzypeanut_sdk import capability_path
        for case in FIXTURE["capabilityPathCases"]:
            arguments = case["capability"], case["major"], case["suffix"]
            with self.subTest(case=case):
                if case["path"] is None:
                    self.assertRaises(ValueError, capability_path, *arguments)
                else:
                    self.assertEqual(capability_path(*arguments), case["path"])

    def test_capability_availability(self):
        from fuzzypeanut_sdk import capability_availability
        for case in FIXTURE["availabilityCases"]:
            reports = [CapabilityStatus("other", CapabilityAvailability.UNAVAILABLE)]
            reports.extend(CapabilityStatus("search", CapabilityAvailability(value)) for value in case["reports"])
            with self.subTest(case=case):
                self.assertEqual(capability_availability("search", reports), case["expected"])

    def test_optional_capability_decisions(self):
        for case in FIXTURE["optionalCapabilityCases"]:
            statuses = [CapabilityStatus(item["capability"], CapabilityAvailability(item["availability"]))
                        for item in case["effective"]]
            with self.subTest(case=case):
                self.assertEqual(allows_optional_contribution(case["required"], statuses),
                                 case["allowed"])

    def test_error_envelope_parity(self):
        cases = FIXTURE["errorCases"] + [{**FIXTURE["idempotencyCases"]["replayConflict"], "method": "POST"}]
        for case in cases:
            with self.subTest(case=case.get("name", "replay")):
                error = api_error(case["status"], case["body"].encode(), case["method"] != "GET")
                self.assertEqual({"status": error.status, "code": error.code, "requestId": error.request_id},
                                 case["expected"])

    def test_cursor_parity(self):
        for case in FIXTURE["cursorCases"]:
            seen = []

            def fetch(cursor, case=case, seen=seen):
                seen.append(cursor)
                return office_resources.ListOfficeResourcesResponse.from_wire(case["pages"][cursor or ""])

            with self.subTest(case=case["name"]):
                if case.get("error"):
                    with self.assertRaises(ValueError):
                        list(pages(fetch))
                    continue
                self.assertEqual([item.reference.id for item in pages(fetch)], case["ids"])
                self.assertEqual(seen, case["cursors"])
        for limit in FIXTURE["invalidLimits"] + ["50", 1.5, True]:
            with self.subTest(limit=limit), self.assertRaises(ValueError):
                page_limit(limit)
        for limit in FIXTURE["validLimits"]:
            self.assertEqual(page_limit(limit), limit)

    def office(self):
        client = Client("https://platform.example", lambda: self.fail("credentials used"), cafile=None)
        return client, OfficeResources(client, "/api/v1/plugins/org.fuzzypeanut.documents")

    def test_office_operations_send_contract_requests(self):
        client, office = self.office()
        key = FIXTURE["idempotencyCases"]["key"]
        resource = FIXTURE["officeResource"]
        with patch.object(client, "request", return_value=resource) as request:
            created = office.create_office_resource(idempotency_key=key,
                                                    body=office_resources.CreateOfficeResourceRequest("Budget"))
            request.assert_called_once_with("/api/v1/plugins/org.fuzzypeanut.documents/resources", method="POST",
                                            idempotency_key=key, body={"title": "Budget"})
            self.assertEqual(created.reference.id, "doc-1")
        with patch.object(client, "request", return_value={"items": [resource], "nextCursor": None}) as request:
            office.list_office_resources(after="opaque+cursor/=1", limit=10)
            request.assert_called_once_with(
                "/api/v1/plugins/org.fuzzypeanut.documents/resources?after=opaque%2Bcursor%2F%3D1&limit=10", method="GET")
        with patch.object(client, "request", return_value={"received": 4}) as request:
            office.import_chunk(id="i", offset=0, sha256="a" * 64, body=b"data")
            request.assert_called_once_with(
                f"/api/v1/plugins/org.fuzzypeanut.documents/import?id=i&offset=0&sha256={'a' * 64}", method="PUT",
                data=b"data")

    def test_idempotency_keys_are_required(self):
        client, office = self.office()
        with patch.object(client, "request") as request:
            for key in FIXTURE["idempotencyCases"]["missingKeys"]:
                with self.subTest(key=key), self.assertRaises(ValueError):
                    office.create_office_resource(idempotency_key=key,
                                                  body=office_resources.CreateOfficeResourceRequest("x"))
                with self.subTest(key=key), self.assertRaises(ValueError):
                    office.begin_import(idempotency_key=key,
                                        body=office_resources.BeginImportRequest("a.docx", 1, "x"))
            request.assert_not_called()
        replay = FIXTURE["idempotencyCases"]["replayConflict"]
        error = api_error(replay["status"], replay["body"].encode(), True)
        with patch.object(client, "request", side_effect=error):
            with self.assertRaises(ApiError) as raised:
                office.create_office_resource(idempotency_key=FIXTURE["idempotencyCases"]["key"],
                                              body=office_resources.CreateOfficeResourceRequest("x"))
        self.assertEqual((raised.exception.status, raised.exception.code), (409, "IDEMPOTENCY_CONFLICT"))

    def test_route_prefixes(self):
        client = Client("https://platform.example", lambda: "proof", cafile=None)
        for prefix in ("/api/v1/plugins/x/", "/api/v1/plugins/x?y=1", "//other.example/api/v1/x", "/api/v1/../x",
                       "https://other.example/api/v1/plugins/x"):
            with self.subTest(prefix=prefix), self.assertRaises(ValueError):
                OfficeResources(client, prefix)

    def test_group_membership_and_recipient_models(self):
        client = Client("https://platform.example", lambda: "proof", cafile=None)
        check = GroupMembershipCheck(AuthorizationCheck.from_wire(FIXTURE["request"]), ["family"])
        with patch.object(client, "request", return_value={"matchedGroupIds": ["family"], "policyRevision": 3}) as request:
            decision = client.check_current_group_membership(check)
            request.assert_called_once_with("/api/v1/authorization/group-membership/check", method="POST",
                                            body={"check": FIXTURE["request"], "groupIds": ["family"]})
        self.assertEqual((decision.matchedGroupIds, decision.policyRevision), (["family"], 3))
        with patch.object(client, "request", return_value={"matchedGroupIds": [], "policyRevision": 0}):
            with self.assertRaises(ValueError):
                client.check_current_group_membership(check)
        page = recipient_discovery.Page.from_wire({"items": [{"kind": "group", "id": "family", "displayName": "Family"}]})
        self.assertEqual((page.items[0].kind, page.nextCursor), ("group", None))
        with self.assertRaises(ValueError):
            recipient_discovery.Recipient.from_wire({"kind": "robot", "id": "x", "displayName": "X"})
        self.assertEqual(office_resources.OfficeFormatsResponse.from_wire({"import": [], "export": []}).to_wire(),
                         {"import": [], "export": []})
        self.assertEqual(authorization.OPERATIONS, ("openAccessHolds", "checkAccessHolds", "readDataMark", "checkApplicationAccess", "checkCurrentGroupMembership", "checkSettingsPermission", "checkDiagnosisGroupAccess", "checkAuthorization"))
        self.assertEqual(len(office_resources.OPERATIONS), 11)


class SettingsCombiningContract(unittest.TestCase):
    def test_shared_vectors(self):
        from fuzzypeanut_sdk import settings
        vectors = json.loads(
            (Path(__file__).resolve().parents[3] / "contracts/settings/combining-v1.json").read_text()
        )
        for case in vectors["merge"]:
            with self.subTest(case=case):
                self.assertEqual(settings.merge_lists(case["levels"]), case["expected"])
        for case in vectors["override"]:
            with self.subTest(case=case):
                self.assertEqual(settings.resolve_override(case["levels"]), case["expected"])
        for case in vectors["limit"]:
            with self.subTest(case=case):
                if case.get("error"):
                    with self.assertRaises(ValueError):
                        settings.resolve_limit(case["levels"], case["chosen"])
                else:
                    self.assertEqual(settings.resolve_limit(case["levels"], case["chosen"]), case["expected"])
        with self.assertRaises(ValueError):
            settings.resolve_limit({}, float("nan"))
        with self.assertRaises(ValueError):
            settings.resolve_limit({"server": {"min": float("inf")}}, 0)
        with self.assertRaises(ValueError):
            settings.resolve_limit({"server": {"min": True}}, 0)

    def test_override_writes(self):
        from fuzzypeanut_sdk import settings
        vectors = Path(__file__).resolve().parents[3] / "contracts/settings/override-writes-v1.json"
        for case in json.loads(vectors.read_text()):
            with self.subTest(case=case):
                self.assertEqual(settings.can_write_override(case["declared"], case["levels"],
                                                             case["target"], case["proposal"]), case["expected"])

    def test_limit_writes(self):
        from fuzzypeanut_sdk import settings
        vectors = json.loads(
            (Path(__file__).resolve().parents[3] / "contracts/settings/limit-writes-v1.json").read_text()
        )
        for case in vectors["conflict"]:
            with self.subTest(case=case):
                if case.get("error"):
                    with self.assertRaises(ValueError):
                        settings.limit_conflict(case["inherited"], case["proposal"])
                else:
                    self.assertEqual(settings.limit_conflict(case["inherited"], case["proposal"]), case["expected"])
        for case in vectors["impact"]:
            with self.subTest(case=case):
                if case.get("error"):
                    with self.assertRaises(ValueError):
                        settings.affected_organizations(case["server"], case["organizations"])
                else:
                    self.assertEqual(settings.affected_organizations(case["server"], case["organizations"]),
                                     set(case["expected"]))
        for proposal in (float("nan"), {"max": float("inf")}, True):
            with self.assertRaises(ValueError):
                settings.limit_conflict({}, proposal)
