"""Observes every replica of the platform services while an authority is withdrawn or a replica fails (replicas.sh).

Runs in the network namespace of the test node, which reaches each Pod by its own address, so an answer is always
attributed to one replica. The node, PostgreSQL and this process share the host's clock.

  watch OUT    repeat one request per target against each replica until /state/stop exists
  report IN T U KIND...  measure the denial of each target of these kinds in IN from T, the authority's own time of the
               withdrawal, until U, the time it was granted again (0: never); every other target must stay served
  load OUT [WRITERS PAUSE [EARLIER]]  read Contacts and write to all seven applications through the Services, as
               clients do, until /state/stop exists: WRITERS for Contacts and one for each other application; first
               repeat the writes that EARLIER left unanswered, with their keys
  outages IN NAME=T...  measure the unavailability after each failure, which must never look like a denial, and after
               which every application must store writes again
  denials IN   no failure in IN looked like a denial
  unanswered IN T  at least one write of IN was fully sent in its first attempt, before T, and had no answer
  absent       no file exists from an upload that a withdrawal interrupted
  verify IN... every write `load` had acknowledged, in these files together, exists exactly once

/state/replicas.json names the Pods, Services and sessions; it never leaves the test's private directory.
"""
import base64
import hashlib
import http.client
import json
import re
import select
import socket
import ssl
import sys
import threading
import time
from datetime import date, timedelta
from pathlib import Path
from urllib.parse import urlencode
from uuid import uuid4

STATE = Path("/state")
STOP = STATE / "stop"
HELD = STATE / "held"
CONFIG = json.loads((STATE / "replicas.json").read_text()) if (STATE / "replicas.json").exists() else {}
ORGANIZATION = "household"
CONTACTS = "/api/v1/plugins/org.fuzzypeanut.contacts/contacts"
CALENDAR = "/api/v1/plugins/org.fuzzypeanut.calendar"
MAIL = "/api/v1/plugins/org.fuzzypeanut.mail/preferences"
OFFICE = {name: f"/api/v1/plugins/org.fuzzypeanut.{name.lower()}/resources"
          for name in ("Documents", "Spreadsheets", "Presentations")}
APPLICATIONS = ("Contacts", "Files", "Mail", "Calendar", *OFFICE)
LIMIT = 5.0  # PRD 0002: a withdrawal is effective on every replica within five seconds.
REFUSED = (401, 403, 404)
# A download that ended before its last byte, by a reset or a closed connection. Its status was sent before the
# withdrawal, so nothing on the wire says why it ended; replicas.sh compares these ends with the refusals Identity
# recorded.
CUT = "cut"
# What has reached the client's own kernel has left the Gateway. A buffer of a fixed size keeps that below 0.2 s of a
# download. Left to grow, it reached tens of MB, and the test measured how long this client took to empty it.
RECEIVE_BUFFER = 256 * 1024


class Pinned(http.client.HTTPSConnection):
    """TLS to one address under the name its certificate carries."""

    def __init__(self, address, name, port=8443, timeout=6, receive_buffer=None):
        self.address, self.receive_buffer = address, receive_buffer
        super().__init__(name, port, context=ssl.create_default_context(cafile="/ca.crt"), timeout=timeout)

    def connect(self):
        raw = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        # Only a size set before the connection opens limits the window it offers.
        if self.receive_buffer:
            raw.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, self.receive_buffer)
        raw.settimeout(self.timeout)
        raw.connect((self.address, self.port))
        self.sock = self._context.wrap_socket(raw, server_hostname=self.host)


def exchange(address, name, method, path, headers, body=None, port=8443, sent=None):
    connection = Pinned(address, name, port)
    try:
        connection.request(method, path, body=body, headers=headers)
        if sent:
            sent()
        response = connection.getresponse()
        return response.status, response.read()
    finally:
        connection.close()


def origin(shell):
    return "https://" + CONFIG["hosts"][shell]


def browser_headers(shell):
    return {"Host": CONFIG["hosts"][shell], "Origin": origin(shell), "X-FP-Organization": ORGANIZATION,
            "Cookie": "__Host-fp_session=" + CONFIG["sessions"][shell]}


def device_headers():
    pair = CONFIG["device"]["username"] + ":" + CONFIG["device"]["password"]
    return {"Host": CONFIG["hosts"]["app"], "Authorization": "Basic " + base64.b64encode(pair.encode()).decode()}


def proof(issuer, audience, scope, extra):
    """The proof a Gateway replica signs for itself; the test holds the installation's own key for it."""
    from cryptography.hazmat.primitives.serialization import load_der_private_key
    key = load_der_private_key(Path("/gateway.key").read_bytes(), password=None)
    now = int(time.time())
    claims = {"iss": issuer, "sub": issuer, "aud": audience, "iat": now, "nbf": now, "exp": now + 4, "scope": scope,
              "jti": str(uuid4()), **extra}
    encode = lambda value: base64.urlsafe_b64encode(value).rstrip(b"=").decode()
    message = ".".join(encode(json.dumps(part).encode()) for part in ({"alg": "EdDSA", "typ": "JWT", "kid": "default"}, claims))
    return message + "." + encode(key.sign(message.encode()))


def shell_name(shell):
    return CONFIG["hosts"][shell].rsplit(":", 1)[0]


def targets():
    """(name, request) pairs; request() returns a status, or None when the replica could not be asked."""
    pods = CONFIG["pods"]
    for shell in ("app", "admin"):
        for index, address in enumerate(pods[shell]):
            yield f"{shell} Gateway {index + 1}: browser session", lambda address=address, shell=shell: exchange(
                address, shell_name(shell), "GET", "/api/v1/session", browser_headers(shell))[0]
    for index, address in enumerate(pods["app"]):
        yield f"app Gateway {index + 1}: Contacts through the Gateway", lambda address=address: exchange(
            address, shell_name("app"), "GET", CONTACTS, browser_headers("app"))[0]
        yield f"app Gateway {index + 1}: Calendar through the Gateway", lambda address=address: exchange(
            address, shell_name("app"), "GET", CALENDAR + "/calendars", browser_headers("app"))[0]
        yield f"app Gateway {index + 1}: WebDAV device credential", lambda address=address: exchange(
            address, shell_name("app"), "PROPFIND", "/dav/webdav/", {**device_headers(), "Depth": "0"})[0]
    for index, address in enumerate(pods["identity"]):
        yield f"Identity {index + 1}: new delegation for the session", lambda address=address: delegate(address)[0]


def delegate(address):
    signed = proof("owner-app", "fp.identity", "identity:delegate", {})
    status, body = exchange(address, "identity", "POST", "/internal/v1/identity/delegations",
        {"Authorization": "Bearer " + signed, "Content-Type": "application/json"},
        json.dumps({"handle": CONFIG["sessions"]["app"], "organizationId": ORGANIZATION, **CONFIG["route"]}))
    return status, body


def check(address, delegated):
    route = CONFIG["route"]
    status, body = exchange(address, "authorization", "POST", "/api/v1/authorization/check",
        {"Authorization": "Bearer " + delegated, "Content-Type": "application/json"},
        json.dumps({"organizationId": ORGANIZATION, "action": route["action"], "resource": {
            "organizationId": ORGANIZATION, "owner": route["resourceOwner"], "type": route["resourceType"],
            "id": route["resourceId"], "capabilityVersion": route["capabilityVersion"]}}))
    if status == 200 and json.loads(body)["decision"] != "allow":
        return 403
    return status


def watch(out):
    samples, lock = {}, threading.Lock()

    def record(name, began, status):
        with lock:
            samples.setdefault(name, []).append((began, time.time(), status))

    def poll(name, request):
        while not STOP.exists():
            began = time.time()
            try:
                status = request()
            except (OSError, http.client.HTTPException):
                status = None
            record(name, began, status)
            time.sleep(.02)

    latest = []

    def mint():
        """Keep the newest delegated proof Identity issued; after the withdrawal it is the last one ever issued."""
        while not STOP.exists():
            for address in CONFIG["pods"]["identity"]:
                try:
                    status, body = delegate(address)
                    if status in (200, 201):
                        latest[:] = [json.loads(body)["proof"]]
                except (OSError, http.client.HTTPException):
                    pass
                time.sleep(.02)

    def transfer(name, address):
        """One open WebDAV download, paced to outlast the withdrawal."""
        connection, begun = Pinned(address, shell_name("app"), timeout=10, receive_buffer=RECEIVE_BUFFER), False
        try:
            connection.request("GET", CONFIG["download"], headers=device_headers())
            response = connection.getresponse()
            record(name, time.time(), response.status)
            begun = response.status == 200
            size, read = int(response.headers["Content-Length"]), 0
            while not STOP.exists():
                began = time.time()
                chunk = response.read1(65536)
                read += len(chunk)
                if not chunk:
                    # A complete body means the download was too short to measure anything.
                    record(name, began, "complete" if read >= size else CUT)
                    return
                record(name, began, 200)
                time.sleep(.004)
        except (OSError, http.client.HTTPException) as failure:
            cut = begun and isinstance(failure, ConnectionResetError)
            record(name, time.time(), CUT if cut else f"lost the connection: {failure!r}")
        finally:
            connection.close()

    def upload(name, address, index):
        """One open WebDAV upload that never ends by itself. The Gateway must refuse it, and Files must keep none of it."""
        connection = Pinned(address, shell_name("app"), timeout=10)

        def answered(began):
            """Records the Gateway's answer, if there is one. Only a status is a refusal."""
            connection.sock.settimeout(.05)
            try:
                answer = connection.sock.recv(4096)
            except TimeoutError:
                # Readable also means a TLS session ticket, which carries no response.
                connection.sock.settimeout(10)
                return False
            status = int(answer.split(b" ", 2)[1]) if answer else "closed without an answer"
            record(name, began, status if status in REFUSED else f"ended with {status}")
            return True

        try:
            connection.putrequest("PUT", f"/dav/webdav/replica-upload-{index}.bin", skip_host=True)
            for header, value in {**device_headers(), "Transfer-Encoding": "chunked"}.items():
                connection.putheader(header, value)
            connection.endheaders()
            while not STOP.exists():
                began = time.time()
                if select.select([connection.sock], [], [], 0)[0] and answered(began):
                    return
                try:
                    connection.send(b"4000\r\n" + bytes(16384) + b"\r\n")
                except OSError:
                    # The Gateway answered and closed between the two calls. The answer is still there to read.
                    if not answered(began):
                        raise
                    return
                record(name, began, 200)
                time.sleep(.05)
        except (OSError, http.client.HTTPException) as failure:
            record(name, time.time(), f"lost the connection: {failure!r}")
        finally:
            connection.close()

    threads = [threading.Thread(target=poll, args=target) for target in targets()]
    threads.append(threading.Thread(target=mint))
    for index, address in enumerate(CONFIG["pods"]["authorization"]):
        threads.append(threading.Thread(target=poll, args=(f"Authorization {index + 1}: last delegated proof issued",
            lambda address=address: check(address, latest[0]) if latest else None)))
    if CONFIG.get("download"):
        for index, address in enumerate(CONFIG["pods"]["app"]):
            threads.append(threading.Thread(target=transfer, args=(f"app Gateway {index + 1}: open WebDAV download", address)))
            threads.append(threading.Thread(target=upload, args=(f"app Gateway {index + 1}: open WebDAV upload", address, index + 1)))
    for thread in threads:
        thread.start()
    time.sleep(3)
    with lock:
        waiting = [name for name, seen in samples.items() if seen[-1][2] not in (200, 207)]
    if waiting:
        STOP.touch()
    else:
        (STATE / "watching").touch()
    for thread in threads:
        thread.join()
    Path(out).write_text(json.dumps(samples))
    assert not waiting, f"not served before the withdrawal: {waiting}: {[samples[name][-1] for name in waiting]}"


def report(source, since, until, expected):
    """expected: the kinds of target the withdrawal must deny; every other target must stay served. `until` is the time
    the authority was granted again, or 0."""
    samples, failed = json.loads(Path(source).read_text()), []
    if until:
        samples = {name: [answer for answer in seen if answer[0] < until] for name, seen in samples.items()}
    for name, seen in sorted(samples.items()):
        what = name.split(": ", 1)[1]
        if expected and what not in expected:
            refused = [(began - since, status) for began, _, status in seen if status in (*REFUSED, CUT)]
            if refused:
                failed.append(f"{name} was refused although nothing it needs was withdrawn: {len(refused)} of {len(seen)} answers,"
                    f" {sorted({str(status) for _, status in refused})}, from {refused[0][0]:.2f} s to {refused[-1][0]:.2f} s after the withdrawal")
            continue
        accepted = [ended for _, ended, status in seen if status in (200, 207)]
        refused = [(began, ended) for began, ended, status in seen if status in (*REFUSED, CUT) and ended > since]
        statuses = "/".join(sorted({str(status) for _, ended, status in seen if status in (*REFUSED, CUT) and ended > since}))
        if not accepted or not refused:
            failed.append(f"{name}: {len(accepted)} accepted and {len(refused)} refused answers, the last {seen[-1][2] if seen else None}")
            continue
        if any(status == "complete" for _, _, status in seen):
            failed.append(f"{name}: the transfer completed before it could be withdrawn")
        # The last answer that still carried authority, and the first refusal: the replica's change lies between them.
        last, first = max(accepted) - since, min(ended for _, ended in refused) - since
        reopened = [began for began, _, status in seen if status in (200, 207) and began > refused[0][1]]
        unavailable = sum(1 for _, ended, status in seen if ended > since and status not in (200, 207, *REFUSED, CUT))
        print(f"MEASURE {name}: last accepted {last * 1000:.0f} ms, first refused {first * 1000:.0f} ms after the withdrawal, with {statuses}"
              f" ({len(seen)} requests, {unavailable} unanswered after it)")
        if last >= LIMIT or reopened:
            failed.append(f"{name}: accepted {last:.2f} s after the withdrawal, {len(reopened)} times after its first refusal")
    if failed:
        sys.exit("FAIL " + "\nFAIL ".join(failed))


def ask(method, path, body=None, headers=None, sent=None):
    """One request of the member through the Gateway's Service, as a browser sends it."""
    if body is not None:
        body, headers = json.dumps(body), {"Content-Type": "application/json", **(headers or {})}
    return exchange(CONFIG["services"]["app"], shell_name("app"), method, path, {**browser_headers("app"), **(headers or {})},
                    body, port=CONFIG["servicePort"], sent=sent)


def pages(path, cursor, following, **query):
    """The items of every page. The next page is asked for with the parameter `cursor` from the answer's `following`."""
    while True:
        status, body = ask("GET", path + "?" + urlencode(query))
        assert status == 200, (path, status, body[:200])
        page = json.loads(body)
        yield from page["items"]
        if page[following] is None:
            return
        query[cursor] = page[following]


def content(name):
    return hashlib.sha256(name.encode()).digest() * 2048  # 64 KiB, which only this write has


def file_path(name):
    return "/dav/webdav/" + name.replace(" ", "-") + ".bin"


def day(name):
    """Spreads the appointments over five years, because Calendar lists at most 2,000 of them at once."""
    return date(2028, 1, 1) + timedelta(days=int(hashlib.sha256(name.encode()).hexdigest(), 16) % 1800)


def store(application, name, key, sent):
    """One attempt to store the write NAME: its status, the answer, and what identifies the stored record."""
    if application == "Contacts":
        status, body = ask("POST", CONTACTS, {"name": name, "email": "replica@example.invalid", "telephone": "+1 555 0100"},
                           {"Idempotency-Key": key}, sent)
        return status, body, json.loads(body)["id"] if status in (200, 201) else None
    if application == "Files":  # A client that repeats an upload to the same path; the content is in the object storage.
        status, body = exchange(CONFIG["services"]["app"], shell_name("app"), "PUT", file_path(name), device_headers(),
                                content(name), port=CONFIG["servicePort"], sent=sent)
        return (200 if status in (201, 204) else status), body, hashlib.sha256(content(name)).hexdigest()
    if application == "Calendar":
        start = day(name)
        status, body = ask("POST", CALENDAR + "/events", {"operation": "create", "details": {"title": name, "description": "",
            "location": "", "when": {"kind": "allDay", "start": str(start), "end": str(start + timedelta(days=1))}}},
            {"Idempotency-Key": key}, sent)
        return status, body, json.loads(body)["id"] if status == 200 else None
    if application in OFFICE:
        status, body = ask("POST", OFFICE[application], {"title": name}, {"Idempotency-Key": key}, sent)
        return status, body, json.loads(body)["reference"]["id"] if status in (200, 201) else None
    # Mail has no key, but a revision: a client whose write had no answer reads whether it was stored. The one writer
    # keeps its last write in one template, so each write must have moved the revision by exactly one.
    status, body = ask("GET", MAIL)
    if status != 200:
        return status, body, None
    stored = json.loads(body)
    revision, value = stored["revision"], stored["value"]
    if name in [template["name"] for template in value["templates"]]:
        return 200, body, revision
    value["templates"] = [template for template in value["templates"] if not template["name"].startswith("Replica write")]
    value["templates"].append({"id": str(uuid4()), "name": name, "subject": name, "html": "<p>Replica</p>"})
    status, body = ask("PUT", MAIL, value, {"If-Match": f'"{revision}"', "Idempotency-Key": key}, sent)
    return status, body, json.loads(body)["revision"] if status == 200 else None


def load(out, writers=2, pause=.2, earlier=None):
    reads, attempted, writes, unanswered, lock = [], [], {}, {}, threading.Lock()
    repeat = {application: [] for application in APPLICATIONS}
    if earlier:
        for name, state in json.loads(Path(earlier).read_text())["unanswered"].items():
            repeat[name.split()[2]].append((name, state))

    def reader():
        while not STOP.exists():
            began = time.time()
            try:
                status = ask("GET", CONTACTS)[0]
            except (OSError, http.client.HTTPException) as failure:
                status = type(failure).__name__
            with lock:
                reads.append((began, time.time(), status))
            time.sleep(.05)

    def writer(application, pause):
        """A client that repeats an unanswered write, with the same idempotency key, until it is acknowledged."""
        waiting = repeat[application]
        while not STOP.exists():
            with lock:
                # One write whose key replicas.sh keeps locked in the database, so that it waits.
                if application == "Contacts" and HELD.exists():
                    waiting.append((f"Replica write {application} {uuid4()}", (HELD.read_text(), 0, None)))
                    HELD.unlink()
                name, (key, attempts, first) = waiting.pop() if waiting else (
                    f"Replica write {application} {uuid4()}", (str(uuid4()), 0, None))
            sent = [first]  # when the first attempt was fully sent
            while True:
                attempts += 1
                began = time.time()
                try:
                    status, body, identifier = store(application, name, key,
                        (lambda: sent.__setitem__(0, time.time())) if attempts == 1 else None)
                except (OSError, http.client.HTTPException) as failure:
                    status, body = type(failure).__name__, b""
                with lock:
                    attempted.append((application, began, time.time(), status))
                if status in (200, 201):
                    with lock:
                        writes[name] = [identifier, attempts]
                    break
                # An earlier attempt without an answer may still have been running: it took the name of the file, or it
                # moved Mail's revision after this one read it. The next attempt sees what it stored.
                overtaken = attempts > 1 and (application, status) in (("Files", 409), ("Mail", 412))
                if status in (400, *REFUSED, 409, 412) and not overtaken:
                    with lock:
                        writes[name] = [None, f"{status} {body[:200]!r}"]
                    break
                if STOP.exists():
                    with lock:  # Never acknowledged: no claim is made about it, unless a later load repeats it.
                        unanswered[name] = [key, attempts, sent[0]]
                    break
                time.sleep(.2)
            time.sleep(pause)

    threads = [threading.Thread(target=reader) for _ in range(4)]
    threads += [threading.Thread(target=writer, args=("Contacts", pause)) for _ in range(writers)]
    threads += [threading.Thread(target=writer, args=(application, max(pause, .1))) for application in APPLICATIONS[1:]]
    for thread in threads:
        thread.start()
    (STATE / "watching").touch()
    for thread in threads:
        thread.join()
    Path(out).write_text(json.dumps({"reads": reads, "attempts": attempted, "writes": writes, "unanswered": unanswered}))


def denials(source):
    signed_out = [status for _, _, status in json.loads(Path(source).read_text())["reads"] if status in REFUSED]
    if signed_out:
        sys.exit(f"FAIL {len(signed_out)} reads were refused as denied during a failure: {sorted(set(signed_out))}")


def unanswered(source, moment):
    waiting = [sent for _, _, sent in json.loads(Path(source).read_text())["unanswered"].values() if sent and sent < moment]
    if not waiting:
        sys.exit("FAIL no write was in flight at the failure, so its repetition is not tested")
    print(f"MEASURE {len(waiting)} writes were sent before the failure and had no answer")


def outages(source, events):
    """The unavailability after each event, and no failure mistaken for a denial."""
    recorded = json.loads(Path(source).read_text())
    reads = recorded["reads"]
    boundaries = [(name, float(moment)) for name, moment in (event.rsplit("=", 1) for event in events)]
    for index, (name, moment) in enumerate(boundaries):
        until = boundaries[index + 1][1] if index + 1 < len(boundaries) else float("inf")
        during = [read for read in reads if moment <= read[0] < until]
        errors = [read for read in during if read[2] != 200]
        recovered = max((read[1] for read in errors), default=moment) - moment
        print(f"MEASURE {name}: {len(errors)} of {len(during)} reads failed, the last {recovered * 1000:.0f} ms after it")
        if not [read for read in during if read[2] == 200]:
            sys.exit(f"FAIL {name}: reads never recovered")
        summary = []
        for application in APPLICATIONS:
            tried = [attempt for attempt in recorded["attempts"] if attempt[0] == application and moment <= attempt[1] < until]
            wrong = [attempt for attempt in tried if attempt[3] not in (200, 201)]
            if not [attempt for attempt in tried if attempt[3] in (200, 201)]:
                sys.exit(f"FAIL {name}: {application} stored no write after it: {sorted({str(attempt[3]) for attempt in tried})}")
            last = max((attempt[2] for attempt in wrong), default=moment) - moment
            summary.append(f"{application} {len(wrong)} of {len(tried)}" + (f", the last {last * 1000:.0f} ms after it" if wrong else ""))
        print(f"MEASURE {name}: attempts to write that failed: {'; '.join(summary)}")
    denials(source)


def absent():
    """No part of an interrupted upload became a file."""
    status, body = exchange(CONFIG["services"]["app"], shell_name("app"), "GET",
        "/api/v1/plugins/org.fuzzypeanut.files/nodes?parent=root&limit=500", browser_headers("app"), port=CONFIG["servicePort"])
    assert status == 200, status
    names = [node["name"] for node in json.loads(body)["items"]]
    assert "replica-download.bin" in names, names
    assert not [name for name in names if name.startswith("replica-upload")], names


def stored(application, writes):
    """{name: the identifiers of every record of that name}, as the application lists them now."""
    found = {}
    if application == "Contacts":
        for contact in pages(CONTACTS, "cursor", "nextCursor", q="Replica write Contacts"):
            found.setdefault(contact["name"], []).append(contact["id"])
    elif application in OFFICE:
        for item in pages(OFFICE[application], "after", "nextCursor", q=f"Replica write {application}", limit=100):
            found.setdefault(item["title"], []).append(item["reference"]["id"])
    elif application == "Calendar":
        seen = set()  # an appointment at the edge of a range may be in two answers
        for offset in range(0, 1800, 90):
            start, end = date(2028, 1, 1) + timedelta(days=offset), date(2028, 1, 1) + timedelta(days=offset + 90)
            status, body = ask("GET", CALENDAR + "/events?" + urlencode({"start": f"{start}T00:00:00Z", "end": f"{end}T00:00:00Z",
                "startDate": start, "endDate": end, "q": "Replica write"}))
            assert status == 200, (status, body[:200])
            for event in json.loads(body):
                if event["id"] not in seen:
                    seen.add(event["id"])
                    found.setdefault(event["details"]["title"], []).append(event["id"])
    else:  # Files gives a second file another name, "... (1).bin", so every file whose name begins like this one counts.
        def device(method, path, headers=None):
            return exchange(CONFIG["services"]["app"], shell_name("app"), method, path, {**device_headers(), **(headers or {})},
                            port=CONFIG["servicePort"])
        status, body = device("PROPFIND", "/dav/webdav/", {"Depth": "1"})
        assert status == 207, (status, body[:200])
        listed = {}
        for path, first in re.findall(r"href>((/dav/webdav/Replica-write-Files-[0-9a-f-]{36})[^<]*)</", body.decode()):
            listed.setdefault(first, []).append(path)
        for name in writes:
            answers = [device("GET", path) for path in listed.get(file_path(name).removesuffix(".bin"), [])]
            found[name] = [hashlib.sha256(body).hexdigest() if status == 200 else status for status, body in answers]
    return found


def verify(*sources):
    writes = {}
    for source in sources:
        writes.update(json.loads(Path(source).read_text())["writes"])
    rejected = {name: result for name, result in writes.items() if result[0] is None}
    assert writes and not rejected, f"rejected writes: {rejected}"
    for application in APPLICATIONS:
        own = {name: result for name, result in writes.items() if name.split()[2] == application}
        assert own, f"no acknowledged write in {application}"
        if application == "Mail":
            revisions = sorted(revision for revision, _ in own.values())
            assert revisions == list(range(revisions[0], revisions[0] + len(own))), f"Mail lost or repeated a write: {revisions}"
            status, body = ask("GET", MAIL)
            assert status == 200, status
            now, last = json.loads(body), next(name for name, (revision, _) in own.items() if revision == revisions[-1])
            assert now["revision"] >= revisions[-1], f"Mail is at {now['revision']}, before the acknowledged {revisions[-1]}"
            if now["revision"] == revisions[-1]:
                assert last in [template["name"] for template in now["value"]["templates"]], f"Mail lost {last}"
        else:
            found = stored(application, own)
            wrong = {name: found.get(name) for name, (identifier, _) in own.items() if found.get(name) != [identifier]}
            assert not wrong, f"{application}: acknowledged writes lost or repeated: {wrong}"
        repeated = sum(1 for _, attempts in own.values() if attempts > 1)
        print(f"MEASURE {application}: {len(own)} acknowledged writes each exist exactly once, {repeated} of them after a retry")


if __name__ == "__main__":
    command, *arguments = sys.argv[1:]
    if command == "watch":
        watch(*arguments)
    elif command == "report":
        report(arguments[0], float(arguments[1]), float(arguments[2]), set(arguments[3:]))
    elif command == "load":
        load(arguments[0], *(convert(value) for convert, value in zip((int, float, str), arguments[1:])))
    elif command == "outages":
        outages(arguments[0], arguments[1:])
    elif command == "denials":
        denials(*arguments)
    elif command == "unanswered":
        unanswered(arguments[0], float(arguments[1]))
    elif command == "absent":
        absent()
    elif command == "verify":
        verify(*arguments)
    else:
        sys.exit("usage: replicas.py watch|report|load|outages|denials|unanswered|absent|verify ...")
