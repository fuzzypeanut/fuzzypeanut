"""The kit accepts an application that keeps the contract and finds each fault below. Nothing here leaves the process."""
import contextlib
import hashlib
import io
import json
from threading import Lock
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

from mail_receiver import INTERFACE, Answer, Failed, check_deliveries, check_parts, check_receiver, message

LIMIT = 2 * 1024 * 1024


class Receiver:
    """A provider in memory. FAULT is one way to break the contract."""
    def __init__(self, fault=None):
        self.fault, self.open, self.stored, self.caused, self.lock = fault, True, {}, [], Lock()

    def say(self, status, value=None):
        return Answer(status, {}, b"" if value is None else json.dumps(value).encode())

    def destination(self, name):
        return {"destinationId": name, "label": name.title(), "availability": "available" if self.open else "unavailable",
                "limits": {"maxMessageBytes": LIMIT, "acceptsAttachments": False}}

    def by_member(self, operation, allowed):
        if not allowed and self.fault != "open to every member":
            return self.say(403)
        path, query = urlsplit(operation).path, parse_qs(urlsplit(operation).query)
        names = ["sales", "support"]
        if path == "/destinations":
            left = [name for name in names if name > query.get("after", [""])[0] or self.fault == "ignores after"]
            size = int(query.get("limit", ["50"])[0])
            return self.say(200, {"items": [self.destination(name) for name in left[:size]], **({"next": left[size - 1]} if len(left) > size else {})})
        name = path.rsplit("/", 1)[1]
        return self.say(200, self.destination(name)) if name in names else self.say(404)

    def without_token(self, method, operation, body, member):
        return self.say(200, {}) if self.fault == ("answers a member" if member else "answers without a token") else self.say(401)

    def effects(self, destination):
        return self.caused.count(("org-a", destination))

    def by_grant(self, call):
        if call.interface != INTERFACE or call.major != 1 or call.direction != "call" and self.fault != "ignores the direction":
            return self.say(403, {"code": "FORBIDDEN"})
        if call.for_member and self.fault != "takes a token for a member":
            return self.say(403, {"code": "FORBIDDEN"})
        if call.destination not in ("sales", "support"):
            return self.say(404, {"code": "DESTINATION_GONE"})
        if call.operation == "/destination":
            state = self.destination(call.destination)
            del state["destinationId"]
            if self.fault != "tells the label":
                del state["label"]
            return self.say(200, state)
        return self.deliver(call, json.loads(call.body))

    def deliver(self, call, body):
        key = {"forgets the caller": (call.organization,), "forgets the organization": (call.caller,)}.get(
            self.fault, (call.organization, call.caller)) + (body["deliveryId"],)
        if self.fault == "tells destinations apart":
            key += (call.destination,)
        same = tuple(body[name] for name in ("contentDigest", "messageId", "routeId", "test") if name != self.fault)
        if self.fault == "compares everything":
            same = json.dumps(body, sort_keys=True)
        with self.lock:
            known = self.stored.get(key)
            if known and (self.fault == "two effects" or self.fault == "an effect elsewhere" and call.destination == "sales"):
                self.caused.append((call.organization, call.destination))
            if known and self.fault != "stores twice" and (self.open or self.fault != "forgets when closed"):
                if known[0] != same:
                    return self.say(409, {"code": "DELIVERY_CONFLICT"})
                reference = str(uuid4()) if self.fault == "new reference" else known[1]
                return self.say(200, {"deliveryId": body["deliveryId"], "disposition": "already-accepted", "reference": reference})
            if not self.open:
                return self.say(503, {"code": "DESTINATION_UNAVAILABLE"})
            if body["attachments"] and self.fault != "drops attachments":
                return self.say(422, {"code": "ATTACHMENTS_REJECTED"})
            if body.get("text", {}).get("bytes", 0) > LIMIT:
                return self.say(400 if self.fault == "wrong status" else 422, {"code": "MESSAGE_TOO_LARGE"})
            if self.fault == "needs headers" and not body["headers"]:
                return self.say(422, {"code": "MESSAGE_REJECTED"})
            self.stored[key] = same, str(uuid4())
            place = body.get("destinationId", call.destination) if self.fault == "believes the body" else call.destination
            self.caused.append((call.organization, place))
            return self.say(200, {"deliveryId": body["deliveryId"], "disposition": "accepted", "reference": self.stored[key][1]})

    def set_open(self, value):
        self.open = value

    def restart(self):
        if self.fault == "forgets at a restart":
            self.stored.clear()

    def check(self):
        check_receiver(by_grant=self.by_grant, by_member=self.by_member, without_token=self.without_token, destination="support",
                       organization="org-a", other_destination="sales", other_organization="org-b", effects=self.effects, set_open=self.set_open, restart=self.restart)


FILE = bytes(range(256)) * 9
DELIVERY = message(text={"value": "Hel", "truncated": True, "bytes": 5}, attachments=[
    {"attachmentId": "a1", "mediaType": "text/plain", "size": len(FILE), "sha256": hashlib.sha256(FILE).hexdigest(), "scanned": False}])


def sender(fault=None):
    """The return operation of a mail application."""
    grant, parts = str(uuid4()), {"text": b"Hello", "a1": FILE}

    def problem(status, code):
        return Answer(status, {}, json.dumps({"code": code}).encode())

    def without_token(method, operation, body, member):
        return Answer(200) if fault == ("answers a member" if member else "answers without a token") else problem(401, "UNAUTHORIZED")

    def by_grant(call):
        wrong = {"ignores the direction": call.direction != "return", "ignores the interface": call.interface != INTERFACE,
                 "ignores the major version": call.major != 1, "takes a token for a member": call.for_member}
        if any(value for name, value in wrong.items() if name != fault):
            return problem(403, "FORBIDDEN")
        url = urlsplit(call.operation)
        _, _, delivery, _, part = url.path.split("/")
        offset, length = (int(parse_qs(url.query)[name][0]) for name in ("offset", "length"))
        if delivery != DELIVERY["deliveryId"] or part not in parts or call.grant != grant and fault != "ignores the grant":
            return problem(404, "PART_UNKNOWN")
        data = parts[part]
        if offset >= len(data) and fault != "empty after the end":
            return problem(416, "RANGE_INVALID")
        piece = data[:length] if fault == "ignores the offset" else data[offset:offset + length]
        return Answer(200, {"Content-Range": f"bytes {offset}-{offset + len(piece) - 1}/{len(data)}"} if fault != "no range" else {}, piece)
    check_parts(by_grant=by_grant, without_token=without_token, delivery=DELIVERY, grant=grant, provider="org.example.desk", destination="support", organization="org-a")


def finds(what, work):
    try:
        with contextlib.redirect_stdout(io.StringIO()):
            work()
    except Failed:
        return
    raise SystemExit(f"FAIL the kit does not find: {what}")


def encoded(*bodies):
    return [json.dumps(body).encode() for body in bodies]


if __name__ == "__main__":
    Receiver().check()
    faults = ["open to every member", "ignores after", "answers without a token", "ignores the direction", "tells the label", "forgets the caller",
              "forgets the organization", "contentDigest", "messageId", "routeId", "test", "compares everything", "stores twice", "new reference",
              "forgets when closed", "drops attachments", "answers a member", "takes a token for a member", "tells destinations apart",
              "two effects", "an effect elsewhere", "believes the body", "wrong status", "needs headers", "forgets at a restart"]
    for fault in faults:
        finds(fault, Receiver(fault).check)
    print(f"PASS the kit finds {len(faults)} faults of a receiver")

    check_deliveries(encoded(DELIVERY, {**DELIVERY, "routeRevision": 2}, message()))
    missing = message()
    del missing["security"]
    long = "ä" * (600 * 1024)
    wrong = {"nothing": [], "a text over 1 MiB of UTF-8": encoded(message(text={"value": long, "bytes": len(long.encode())})), "a changed repeat": encoded(DELIVERY, {**DELIVERY, "contentDigest": "0" * 64}), "a missing field": encoded(missing),
             "a wrong length": encoded(message(text={"value": "Hello", "bytes": 4})), "no JSON": [b"{"],
             "attachments although omitted": encoded({**DELIVERY, "attachmentsOmitted": True}),
             "a request that is too large": encoded(message(filler="x" * 4 * 1024 * 1024))}
    for fault, bodies in wrong.items():
        finds(fault, lambda bodies=bodies: check_deliveries(bodies))
    sender()
    faults = ["ignores the direction", "ignores the interface", "ignores the major version", "takes a token for a member",
              "answers without a token", "answers a member", "ignores the grant", "empty after the end", "ignores the offset", "no range"]
    for fault in faults:
        finds(fault, lambda fault=fault: sender(fault))
    print(f"PASS the kit finds {len(wrong) + len(faults)} faults of a mail application")
