"""Conformance of the two sides of fp.mail.receiver 1.0.0 (contracts/services/v1.md). README.md says how to use it.

The kit sends no request itself. The application's own test hands it functions that do, because only that test knows how
its build stands in for the platform. The kit decides what is sent and whether the answer fits the contract.
"""
from collections.abc import Callable, Mapping
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
import hashlib
import json
from pathlib import Path
import re
from uuid import uuid4

from jsonschema import Draft202012Validator

CONTRACT = Path(__file__).resolve().parents[1] / "fp.mail.receiver-1.0.0.openapi.json"
INTERFACE = "fp.mail.receiver"
MAX_REQUEST = 4 * 1024 * 1024
MAX_PART = 2 * 1024 * 1024


@dataclass(frozen=True)
class Answer:
    status: int
    headers: Mapping[str, str] = field(default_factory=dict)
    body: bytes = b""


@dataclass(frozen=True)
class Call:
    """One call by grant, as the Gateway forwards it. The operation is the path below the offered route, with its query.

    The stand-in for Authorization answers the verification with exactly these values.
    """
    method: str
    operation: str
    destination: str
    organization: str
    caller: str
    body: bytes = b""
    grant: str = field(default_factory=lambda: str(uuid4()))
    direction: str = "call"
    interface: str = INTERFACE
    major: int = 1
    # The verification then names a member's account, and no grant, destination or direction.
    for_member: bool = False


class Failed(AssertionError):
    pass


class _Report:
    def __init__(self, contract):
        self.document = json.loads(Path(contract).read_text(encoding="utf-8"))
        self.wrong, self.skipped, self.passed = [], [], 0

    def expect(self, what, actual, wanted):
        if actual == wanted:
            self.passed += 1
        else:
            self.wrong.append(f"{what}: {actual!r} instead of {wanted!r}")
        return actual == wanted

    def schema(self, what, reference, value):
        schema = {"$ref": f"#/components/schemas/{reference}", "components": self.document["components"]}
        checker = Draft202012Validator(schema, format_checker=Draft202012Validator.FORMAT_CHECKER)
        # Only the place and the rule: the value can be content.
        problems = [f"{'/'.join(map(str, error.absolute_path)) or 'the body'} breaks {error.validator}" for error in checker.iter_errors(value)]
        return self.expect(f"{what}, {reference}", problems, [])

    def json(self, what, answer, status, reference="Problem", code=None):
        """The body of an answer that must have this status and fit its schema, or an empty one."""
        if not self.expect(what, answer.status, status):
            return {}
        try:
            value = json.loads(answer.body)
        except ValueError:
            self.wrong.append(f"{what}: the body is not JSON")
            return {}
        if not self.schema(what, reference, value):
            return {}
        if code is not None:
            self.expect(f"{what}, code", value["code"], code)
        return value

    def refused(self, what, answer):
        self.expect(f"{what} is refused with 401 or 403", answer.status in (401, 403), True)

    def end(self, title):
        for item in self.skipped:
            print(f"NOT CHECKED {item}")
        if self.wrong:
            raise Failed(f"{title} breaks the contract:\n" + "\n".join(self.wrong))
        print(f"PASS {title}: {self.passed} checks")


def message(**changes):
    """A delivery with every required field and one that no version knows."""
    name = str(uuid4())
    return {"deliveryId": str(uuid4()), "contentDigest": hashlib.sha256(name.encode()).hexdigest(), "messageId": name,
            "routeId": str(uuid4()), "routeRevision": 1, "receivedAt": "2026-01-02T03:04:05Z", "test": False, "hops": 0,
            "envelope": {"routedAddress": "support@example.test"},
            "headers": {"from": [{"address": "customer@example.test"}], "subject": "Printer"},
            "security": {"senderVerified": False, "checks": []}, "text": {"value": "Hello", "bytes": 5},
            "attachments": [], "attachmentsOmitted": False, "aLaterField": 1, **changes}


def check_receiver(*, by_grant: Callable[[Call], Answer], by_member: Callable[[str, bool], Answer],
                   without_token: Callable[[str, str, bytes, bool], Answer], destination: str, organization: str,
                   other_destination: str | None = None, other_organization: str | None = None,
                   effects: Callable[[str], int] | None = None, set_open: Callable[[bool], None] | None = None,
                   restart: Callable[[], None] | None = None, caller: str = "org.example.mail", contract: Path = CONTRACT) -> None:
    """The provider: an application that receives email.

    by_member(operation, allowed) reads as a member of the organization who may, or may not, use the offered route.
    without_token(method, operation, body, member) sends the request of a Gateway without X-FP-Service-Call. If member is
    true it has the valid delegation of a member who may use the offered route, otherwise it has no Authorization header.
    destination must be open for that member, other_destination too. other_organization has a destination with the same ID.
    effects(destination) counts what the deliveries of the organization to it have caused, for example messages in tickets.
    It waits until the receiver has no open job, because the effect can come later than the answer.
    set_open closes the destination and opens it again. restart starts the application again and waits until it is ready.
    """
    report = _Report(contract)

    def ask(operation, method="GET", body=None, **changes):
        data = b"" if body is None else json.dumps(body).encode()
        return by_grant(Call(**{"method": method, "operation": operation, "destination": destination, "organization": organization,
                                "caller": caller, "body": data, **changes}))

    def deliver(body, **changes):
        return ask("/deliveries", "POST", body, **changes)

    def accepted(what, body, disposition="accepted", **changes):
        receipt = report.json(what, deliver(body, **changes), 200, "Receipt")
        if receipt:
            report.expect(f"{what}, deliveryId and disposition", (receipt["deliveryId"], receipt["disposition"]), (body["deliveryId"], disposition))
        return receipt

    # Destinations for a member
    listed = report.json("the list of destinations", by_member("/destinations", True), 200, "Destinations").get("items", [])
    names = [item["destinationId"] for item in listed]
    report.expect("the destination of this test is listed", destination in names, True)
    report.expect("no destination is listed twice", len(set(names)), len(names))
    pages, after = [], ""
    for _ in range(len(names) + 1):
        page = report.json("a page of destinations", by_member("/destinations?limit=1" + after, True), 200, "Destinations")
        report.expect("a page is not longer than its limit", len(page.get("items", [])) <= 1, True)
        pages += [item["destinationId"] for item in page.get("items", [])]
        if "next" not in page:
            break
        after = "&after=" + page["next"]
    report.expect("the pages give the beginning of the list in the same order", pages[:len(names)], names)
    one = report.json("one destination", by_member(f"/destinations/{destination}", True), 200, "Destination")
    report.expect("it is the one of the list", [one], [item for item in listed if item["destinationId"] == destination])
    gone = "conformance-" + str(uuid4())
    report.expect("a destination that does not exist", by_member(f"/destinations/{gone}", True).status, 404)
    report.expect("the list for a member without access", by_member("/destinations", False).status, 403)
    report.expect("a destination for a member without access", by_member(f"/destinations/{destination}", False).status in (403, 404), True)

    # The state for the mail application
    state = report.json("the state of the destination", ask("/destination"), 200, "DestinationState")
    report.expect("the destination is available and has no label", (state.get("availability"), "label" in state), ("available", False))
    report.json("the state of a destination that is gone", ask("/destination", destination=gone), 404, code="DESTINATION_GONE")
    limits = state.get("limits", {"maxMessageBytes": 1, "acceptsAttachments": False})

    # One effect for each delivery
    first = message()
    count = effects or (lambda _: 0)
    before = count(destination)
    receipt = accepted("a delivery", first)
    accepted("a delivery without headers", message(headers={}))
    accepted("a test message", message(test=True))
    again = accepted("a repeat with other fields that may differ", {**first, "routeRevision": 2, "headers": {}, "hops": 1}, "already-accepted")
    report.expect("a repeat has the same reference", again.get("reference"), receipt.get("reference"))
    if other_destination is None:
        report.skipped.append("a repeat for another destination, and a destination that the body names")
    else:
        elsewhere = count(other_destination)
        accepted("a repeat with a grant for another destination", first, "already-accepted", destination=other_destination)
        accepted("a delivery whose body names another destination", message(destinationId=other_destination))
        report.expect("neither of them has an effect in the other destination", count(other_destination), elsewhere)
    for name, value in [("contentDigest", "0" * 64), ("messageId", "another"), ("routeId", str(uuid4())), ("test", True)]:
        report.json(f"a repeat with another {name}", deliver({**first, name: value}), 409, code="DELIVERY_CONFLICT")
    accepted("the same delivery after the conflicts", first, "already-accepted")
    if effects is None:
        report.skipped.append("what the deliveries cause: only the answers were checked")
    else:
        report.expect("these deliveries have one effect each", count(destination) - before, 3 if other_destination is None else 4)
    accepted("the same deliveryId of another application", first, caller=caller + ".other")
    if other_organization is None:
        report.skipped.append("the same deliveryId in another organization")
    else:
        accepted("the same deliveryId in another organization", first, organization=other_organization)
    together = message()
    before = count(destination)
    with ThreadPoolExecutor(4) as pool:
        answers = list(pool.map(deliver, [together] * 4))
    answers.append(deliver(together))
    # A busy receiver may refuse some of them, as long as nothing was stored for those.
    receipts = [json.loads(answer.body) for answer in answers if answer.status == 200]
    report.expect("four at once are stored or refused as busy", {answer.status for answer in answers} <= {200, 503}, True)
    report.expect("four at once are accepted once", [item.get("disposition") for item in receipts].count("accepted"), 1)
    report.expect("four at once have one reference", len({item.get("reference") for item in receipts}), 1)
    if effects is not None:
        report.expect("four at once have one effect", count(destination) - before, 1)

    # What it does not take
    report.json("a delivery to a destination that is gone", deliver(message(), destination=gone), 404, code="DESTINATION_GONE")
    report.json("a message over the stated size", deliver(message(text={"bytes": limits["maxMessageBytes"] + 1})), 422, code="MESSAGE_TOO_LARGE")
    attached = message(attachments=[{"attachmentId": "a1", "mediaType": "text/plain", "size": 1, "sha256": hashlib.sha256(b"a").hexdigest(), "scanned": False}])
    if limits["acceptsAttachments"]:
        if limits.get("maxAttachments", 1) and limits.get("maxAttachmentBytes", 1):
            accepted("a message with an attachment", attached)
    else:
        report.json("an attachment that the receiver does not take", deliver(attached), 422, code="ATTACHMENTS_REJECTED")
    if limits["maxMessageBytes"] >= 1024 * 1024:
        accepted("a text of 1 MiB", message(text={"value": "x" * (1024 * 1024), "bytes": 1024 * 1024}))

    # Whom it does not answer
    fresh = message()
    data = json.dumps(fresh).encode()
    for member, name in [(False, "without a token"), (True, "with a member's delegation and no token")]:
        report.refused(f"a delivery {name}", without_token("POST", "/deliveries", data, member))
        report.refused(f"the state {name}", without_token("GET", "/destination", b"", member))
    report.refused("a delivery with a token for a member", deliver(fresh, for_member=True))
    report.refused("the state with a token for a member", ask("/destination", for_member=True))
    for name, changes in [("direction", {"direction": "return"}), ("interface", {"interface": "fp.content.provider"}), ("major version", {"major": 2})]:
        report.refused(f"a delivery with another {name}", deliver(fresh, **changes))
    accepted("a delivery after it was refused", fresh)

    if set_open is None:
        report.skipped.append("a destination that is closed")
    else:
        late = message()
        set_open(False)
        try:
            closed = report.json("the state of a closed destination", ask("/destination"), 200, "DestinationState")
            report.expect("a closed destination", closed.get("availability"), "unavailable")
            report.json("a delivery to a closed destination", deliver(late), 503, code="DESTINATION_UNAVAILABLE")
            accepted("a repeat for a closed destination", first, "already-accepted")
        finally:
            set_open(True)
        accepted("the delivery after it is open again", late)
    if restart is None:
        report.skipped.append("a repeat after a restart")
    else:
        restart()
        accepted("a repeat after a restart", first, "already-accepted")
    report.end("the receiver")


def check_deliveries(bodies: list[bytes], contract: Path = CONTRACT) -> None:
    """The consumer: every body that a mail application sent to POST /deliveries in its own test, repeats included."""
    report = _Report(contract)
    sent = {}
    report.expect("there is something to check", len(bodies) > 0, True)
    for number, data in enumerate(bodies):
        what = f"delivery {number}"
        report.expect(f"{what} fits into a request", len(data) <= MAX_REQUEST, True)
        try:
            body = json.loads(data)
        except ValueError:
            report.wrong.append(f"{what} is not JSON")
            continue
        if not report.schema(what, "Delivery", body):
            continue
        same = tuple(body[name] for name in ("contentDigest", "messageId", "routeId", "test"))
        report.expect(f"{what} repeats its delivery unchanged", same == sent.setdefault(body["deliveryId"], same), True)
        for name in ("text", "html"):
            value = body.get(name, {}).get("value")
            if value is not None:
                size, whole = len(value.encode()), body[name]["bytes"]
                report.expect(f"{what}, length of {name}", size < whole if body[name].get("truncated") else size == whole, True)
                report.expect(f"{what}, {name} has at most 1 MiB of UTF-8", size <= 1024 * 1024, True)
        report.expect(f"{what} has no attachments when they are omitted", body["attachmentsOmitted"] and body["attachments"] != [], False)
        identifiers = [item["attachmentId"] for item in body["attachments"]]
        report.expect(f"{what} names each attachment once", len(set(identifiers)), len(identifiers))
    report.end("the deliveries")


def check_parts(*, by_grant: Callable[[Call], Answer], without_token: Callable[[str, str, bytes, bool], Answer], delivery: Mapping,
                grant: str, provider: str, destination: str, organization: str, contract: Path = CONTRACT) -> None:
    """The consumer: its return operation, for a delivery that it sent under this grant.

    by_grant sends the call to the returnRoute of the mail application. The caller of a return call is the provider.
    without_token is the one of check_receiver, for the returnRoute.
    """
    report = _Report(contract)

    def path(part, offset, length, name=delivery["deliveryId"]):
        return f"/deliveries/{name}/parts/{part}?offset={offset}&length={length}"

    def read(part, offset, length, name=delivery["deliveryId"], **changes):
        return by_grant(Call(**{"method": "GET", "operation": path(part, offset, length, name),
                                "destination": destination, "organization": organization, "caller": provider, "grant": grant,
                                "direction": "return", **changes}))

    def whole(part, size):
        data = b""
        while len(data) < size:
            # Two pieces at least, so that a wrong offset shows.
            wanted = min(MAX_PART, max(1, (size + 1) // 2))
            answer = read(part, len(data), wanted)
            if not report.expect(f"reading {part}", answer.status, 200) \
                    or not report.expect(f"a piece of {part} is not empty and not too long", 0 < len(answer.body) <= wanted, True):
                return None
            stated = {name.lower(): value for name, value in answer.headers.items()}.get("content-range", "")
            found = re.fullmatch(r"bytes (\d+)-(\d+)/(\d+)", stated)
            if not report.expect(f"Content-Range of {part}", found and tuple(map(int, found.groups())),
                                 (len(data), len(data) + len(answer.body) - 1, size)):
                return None
            data += answer.body
        return data

    parts = [(name, delivery[name]["bytes"], None) for name in ("text", "html") if delivery.get(name, {}).get("bytes")]
    parts += [(item["attachmentId"], item["size"], item["sha256"]) for item in delivery["attachments"] if item["size"]]
    if not parts:
        raise Failed("the delivery has no part to read")
    for part, size, digest in parts:
        data = whole(part, size)
        if data is None:
            continue
        if digest is not None:
            report.expect(f"SHA-256 of {part}", hashlib.sha256(data).hexdigest(), digest)
        elif "value" in delivery[part]:
            report.expect(f"{part} begins as in the delivery", data.startswith(delivery[part]["value"].encode()), True)
    part, size, _ = parts[0]
    report.json("reading after the end", read(part, size, 1), 416, code="RANGE_INVALID")
    report.json("an unknown part", read("conformance-unknown", 0, 1), 404, code="PART_UNKNOWN")
    report.json("an unknown delivery", read(part, 0, 1, name=str(uuid4())), 404, code="PART_UNKNOWN")
    report.json("a delivery of another grant", read(part, 0, 1, grant=str(uuid4())), 404, code="PART_UNKNOWN")
    for name, changes in [("the direction of a delivery", {"direction": "call"}), ("another interface", {"interface": "fp.content.provider"}),
                          ("another major version", {"major": 2}), ("a token for a member", {"for_member": True})]:
        report.refused(f"reading with {name}", read(part, 0, 1, **changes))
    for member, name in [(False, "without a token"), (True, "with a member's delegation and no token")]:
        report.refused(f"reading {name}", without_token("GET", path(part, 0, 1), b"", member))
    report.end("the return operation")
