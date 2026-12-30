"""Calls between applications without a network: the bound text, the error classes and what a provider accepts."""
from base64 import urlsafe_b64decode, urlsafe_b64encode
from http.client import HTTPException
import json
from pathlib import Path
import time
import unittest
from unittest.mock import patch
from uuid import uuid4

from fuzzypeanut_sdk import services
from fuzzypeanut_sdk.services import Refused, Retry, Services, Unavailable, Unknown

VECTORS = json.loads((Path(__file__).parents[3] / "contracts/fixtures/service-call-vectors.json").read_text())
TOKEN = "t" * 43


def encode(value):
    return urlsafe_b64encode(json.dumps(value).encode()).decode().rstrip("=")


def decode(part):
    return json.loads(urlsafe_b64decode(part + "=" * (-len(part) % 4)))


class ServicesTest(unittest.TestCase):
    def setUp(self):
        self.sent, self.answers = [], []
        with patch("ssl.create_default_context"):
            self.services = Services.from_application(
                {"workloadIdentity": "fp.workload.a", "authorizationOrigin": "https://authorization:8443/",
                 "services": {"origin": "https://gateway:8445"}}, lambda data: b"s" * 64, cafile="unused")
            self.without = Services.from_application(
                {"workloadIdentity": "fp.workload.a", "authorizationOrigin": "https://authorization:8443/"},
                lambda data: b"s" * 64, cafile="unused")
        self.services._exchange = self.exchange
        self.without._exchange = self.exchange

    def exchange(self, origin, method, target, headers, body, seconds):
        self.sent.append((origin, method, target, headers, body))
        answer = self.answers.pop(0)
        if isinstance(answer, Exception):
            raise answer
        return answer

    def platform(self, status, kind, code, **more):
        body = json.dumps({"class": kind, "code": code, **more}).encode()
        self.answers.append((status, {"x-fp-service-result": "platform"}, body))

    def verified(self, **more):
        value = {"callId": str(uuid4()), "depth": 1, "organizationId": "home", "callerPluginId": "org.example.mail",
                 "interface": "fp.mail.receiver", "major": 1, **more}
        self.answers.append((200, {}, json.dumps(value).encode()))
        return value

    def test_vectors(self):
        self.assertEqual(len(VECTORS["cases"]), 3)
        for case in VECTORS["cases"]:
            with self.subTest(case["id"]):
                digest = services.content_digest(case["body"].encode())
                self.assertEqual(services.command_digest(case["method"], case["target"], digest, case["delegation"],
                                                         case["parentCall"]), case["commandDigest"])

    def test_a_question_is_never_unknown(self):
        self.platform(401, "unknown", "PROOF_REPLAYED")
        self.answers.append((500, {}, b"oops"))
        for _ in range(2):
            with self.assertRaises(Retry):
                self.services.grant_states([])

    def test_a_wrong_header_value_is_not_sent(self):
        for wrong in ({"content_type": "a\r\nb: c"}, {"accept": ""}, {"idempotency_key": chr(233)}, {"idempotency_key": " a"}):
            with self.subTest(wrong), self.assertRaises(ValueError):
                self.services.call(str(uuid4()), "POST", "/a", **wrong)
        self.assertEqual(self.sent, [])

    def test_a_call_is_bound_and_names_its_parent_only_inside(self):
        grant = {"grantId": str(uuid4()), "revision": 2, "destinationId": "a", "direction": "call"}
        value = self.verified(grant=grant)
        call = self.services.verify(TOKEN, "POST", "/deliveries", b"{}")
        self.assertEqual((call.grant.destination_id, call.member_id, call.current), ("a", None, True))
        asked = json.loads(self.sent[0][4])
        self.assertEqual(asked["contentDigest"], services.content_digest(b"{}"))
        claims = decode(self.sent[0][3]["Authorization"].split(".")[1])
        self.assertEqual((claims["scope"], claims["command_digest"]),
                         (services.CHECK_SCOPE, services.content_digest(self.sent[0][4])))
        done = (200, {"x-fp-service-result": "provider", "content-type": "text/plain"}, b"ok")
        self.answers += [done, done]
        with services.handling(call):
            self.assertEqual(self.services.call(grant["grantId"], "GET", "/deliveries/1?offset=0").body, b"ok")
        self.services.call(grant["grantId"], "GET", "/deliveries/1?offset=0")
        inside, outside = self.sent[1][3], self.sent[2][3]
        self.assertEqual(inside["X-FP-Parent-Call"], value["callId"])
        self.assertNotIn("X-FP-Parent-Call", outside)
        proofs = [decode(item["Authorization"].split(".")[1]) for item in (inside, outside)]
        self.assertNotEqual(proofs[0]["jti"], proofs[1]["jti"])
        self.assertLessEqual(proofs[0]["exp"] - proofs[0]["iat"], 5)
        self.assertEqual(proofs[0]["command_digest"], services.command_digest(
            "GET", self.sent[1][2], services.content_digest(b""), None, value["callId"]))

    def test_error_classes(self):
        grant = str(uuid4())
        for status, kind, code, expected in ((503, "retry", "CALL_LIMIT", Retry),
                                             (401, "retry", "PROOF_INVALID", Retry),
                                             (503, "unavailable", "SET_ASIDE", Unavailable),
                                             (403, "refused", "GRANT_WITHDRAWN", Refused),
                                             (401, "unknown", "PROOF_REPLAYED", Unknown)):
            self.platform(status, kind, code)
            with self.subTest(code), self.assertRaises(expected) as caught:
                self.services.call(grant, "POST", "/deliveries", body=b"{}")
            self.assertEqual((caught.exception.kind, caught.exception.code), (kind, code))
        for answer in (HTTPException(), TimeoutError(), (502, {}, b"<html>"), (200, {}, b"{}"), services._TooLarge(),
                       (403, {"x-fp-service-result": "platform"}, b'{"class":"new","code":"X"}')):
            self.answers.append(answer)
            with self.subTest(answer), self.assertRaises(Unknown):
                self.services.call(grant, "POST", "/deliveries", body=b"{}")
        self.answers.append(services._NotSent())
        with self.assertRaises(Retry):
            self.services.call(grant, "POST", "/deliveries", body=b"{}")
        with self.assertRaises(Unavailable):
            self.without.call(grant, "POST", "/deliveries", body=b"{}")

    def test_nothing_is_sent_for_an_invalid_call(self):
        grant = str(uuid4())
        for operation in ("deliveries", "/../x", "/a//b", "/a%2fb", "/a#b", "/a b", "//host/a"):
            with self.subTest(operation), self.assertRaises(ValueError):
                self.services.call(grant, "GET", operation)
        with self.assertRaises(ValueError):
            self.services.call(grant, "POST", "/a", body=b"x" * (services.MAX_BODY + 1))
        with self.assertRaises(ValueError):
            self.services.call_for_member("a.b.c", "../x", "fp.mail.receiver", 1, "GET", "/a")
        self.assertEqual(self.sent, [])

    def test_a_provider_accepts_only_the_verified_kind_of_caller(self):
        member, other = str(uuid4()), str(uuid4())
        delegation = f"Bearer h.{encode({'sub': member})}.s"
        self.verified(memberId=member)
        self.assertEqual(self.services.verify(TOKEN, "GET", "/a", b"", delegation).member_id, member)
        for authorization in (None, f"Bearer h.{encode({'sub': other})}.s", "Bearer broken"):
            self.verified(memberId=member)
            with self.subTest(authorization), self.assertRaises(Refused):
                self.services.verify(TOKEN, "GET", "/a", b"", authorization)
        grant = {"grantId": str(uuid4()), "revision": 1, "destinationId": "a", "direction": "call"}
        self.verified(grant=grant)
        with self.assertRaises(Refused):
            self.services.verify(TOKEN, "GET", "/a", b"", delegation)
        self.verified(grant=grant, memberId=member)
        with self.assertRaises(Retry):
            self.services.verify(TOKEN, "GET", "/a", b"", delegation)
        for status, expected in ((403, Refused), (400, Refused), (401, Retry), (503, Retry), (302, Retry)):
            self.answers.append((status, {}, b""))
            with self.subTest(status), self.assertRaises(expected):
                self.services.verify(TOKEN, "GET", "/a", b"")
        count = len(self.sent)
        for token in (None, "", "short", "t" * 44):
            with self.subTest(token), self.assertRaises(Refused):
                self.services.verify(token, "GET", "/a", b"")
        self.assertEqual(len(self.sent), count)

    def test_states_hold_for_four_seconds_from_the_question(self):
        grant = str(uuid4())
        body = {"applicationActive": True, "grants": [
            {"grantId": grant, "state": "valid", "revision": 1, "consumer": "org.example.mail", "provider": "org.example.desk",
             "interface": "fp.mail.receiver", "major": 1, "destinationId": "a", "directions": ["call"]}]}
        self.answers.append((200, {"x-fp-service-result": "platform"}, json.dumps(body).encode()))
        states = self.services.grant_states([grant])
        self.assertTrue(states.allows(grant))
        self.assertEqual((states.grants[0].provider, states.grants[0].destination_id), ("org.example.desk", "a"))
        self.assertFalse(states.allows(str(uuid4())))
        with patch("time.monotonic", return_value=time.monotonic() + 4.1):
            self.assertFalse(states.allows(grant))
        for answer in (HTTPException(), (200, {}, b'{"applicationActive":true,"grants":[]}'),
                       (200, {}, json.dumps({"applicationActive": True, "grants": [
                           {"grantId": grant, "state": "valid", "revision": 1}]}).encode())):
            self.answers.append(answer)
            with self.assertRaises(Retry):
                self.services.grant_states([grant])
        self.platform(503, "retry", "PLATFORM_UNAVAILABLE")
        with self.assertRaises(Retry):
            self.services.grant_states([grant])

    def test_pauses_grow(self):
        self.assertLess(services.retry_pause(1), 2)
        self.assertGreater(services.retry_pause(6), 20)
        self.assertLessEqual(services.retry_pause(100), 375)
        self.assertGreaterEqual(services.retry_pause(1, Retry("CALL_LIMIT", 60)), 60)


if __name__ == "__main__":
    unittest.main()
