import json
from pathlib import Path
import unittest
from unittest.mock import patch

from fuzzypeanut_sdk import (
    CapabilityAvailability, CapabilityStatus, Client, EventEnvelope, ResourceReference,
    allows_optional_contribution, is_canonical_api_path,
)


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

    def test_optional_capability_decisions(self):
        for case in FIXTURE["optionalCapabilityCases"]:
            statuses = [CapabilityStatus(item["capability"], CapabilityAvailability(item["availability"]))
                        for item in case["effective"]]
            with self.subTest(case=case):
                self.assertEqual(allows_optional_contribution(case["required"], statuses),
                                 case["allowed"])
