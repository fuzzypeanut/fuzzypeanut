"""The Rust SDK behind the functions of the Python SDK, so that one live test covers both."""
from base64 import b64decode, b64encode
from concurrent.futures import Future
import json
from pathlib import Path
import subprocess
from threading import Lock, Thread
import time

from cryptography.hazmat.primitives.serialization import Encoding, NoEncryption, PrivateFormat
from fuzzypeanut_sdk import services as sdk

PROGRAM = Path("/app/fp-services-peer")


class RustServices:
    def __init__(self, folder, application, key, cafile):
        name = application["workloadIdentity"]
        (folder / f"{name}.json").write_text(json.dumps(application))
        (folder / f"{name}.key").write_bytes(key.private_bytes(Encoding.DER, PrivateFormat.PKCS8, NoEncryption()))
        self.program = subprocess.Popen([PROGRAM, folder / f"{name}.json", cafile, folder / f"{name}.key"], text=True, bufsize=1,
                                        stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        self.lock, self.open, self.count = Lock(), {}, 0
        Thread(target=self.read, daemon=True).start()

    def read(self):
        for line in self.program.stdout:
            answer = json.loads(line)
            self.open.pop(answer["id"]).set_result(answer)

    def ask(self, what, **values):
        result = Future()
        with self.lock:
            self.count += 1
            self.open[self.count] = result
            self.program.stdin.write(json.dumps({"id": self.count, "do": what, "parent": sdk._parent.get(), **values}) + "\n")
        answer = result.result(40)
        if "kind" in answer:
            raise sdk._KINDS[answer["kind"]](answer["code"], answer["after"])
        return answer["value"]

    def providers(self, interface, major):
        return [sdk.Provider(*item) for item in self.ask("providers", interface=interface, major=major)]

    def grant_states(self, ids):
        value = self.ask("states", ids=list(ids))
        grants = []
        for item in value["grants"]:
            target = item.pop("target") or {}
            if target:
                target["directions"] = tuple(target["directions"])
            grants.append(sdk.GrantState(**item, **target))
        return sdk.GrantStates(value["active"], tuple(grants), time.monotonic() + value["left"])

    def request(self, what, method, operation, body=b"", content_type=None, idempotency_key=None, **values):
        status, data, *rest = self.ask(what, method=method, operation=operation, body=b64encode(body).decode(), contentType=content_type,
                                       idempotencyKey=idempotency_key, **values)
        return sdk.Answer(status, b64decode(data), *rest)

    def call(self, grant, method, operation, **options):
        return self.request("call", method, operation, grant=grant, **options)

    def call_for_member(self, delegation, provider, interface, major, method, operation, **options):
        return self.request("member", method, operation, delegation=delegation, provider=provider, interface=interface, major=major, **options)

    def verify(self, token, method, operation, body, authorization=None):
        value = self.ask("verify", token=token or "", method=method, operation=operation, body=b64encode(body).decode(), authorization=authorization)
        return sdk.ServiceCall(*value["call"], value["grant"] and sdk.Grant(*value["grant"]), time.monotonic() + value["left"])
