"""Holds on a member's access (PRD 0103) against HTTPS, a real TLS PostgreSQL and a fake Identity.

A hold ends for good with the first loss of the access, also if the member has it again before anybody asks. Nothing else
ends one, and a failure decides nothing.
"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from hashlib import sha256
from http.server import ThreadingHTTPServer
import json
import os
from pathlib import Path
import ssl
import subprocess
import tempfile
import threading
import time
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from uuid import uuid4

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, NoEncryption, PrivateFormat
import psycopg

import application_access as fixture
from application_access import (ACTION, BASE, CALENDAR, CALENDAR_ACTION, CALENDAR_ROUTE, PLUGIN, ROUTE, SCOPE, database, encode,
                                identity_name, pem, token)

ORG, HOLDS = "holding", "/api/v1/authorization/access-holds"


class Identity(fixture.Identity):
    counts = {}

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert body["disabledCount"] is True
        data = json.dumps({"accounts": [{"id": item, "displayName": "Member", "disabledCount": self.counts.get(item, 0)}
                                        for item in body["accountIds"] if item not in self.disabled]}).encode()
        self.send_response(self.status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def route(plugin, name):
    return fixture.route(plugin, name, ORG)


def main():
    executable, tls = "/app/fp-authorization", ssl.create_default_context(cafile="/fixture/ca.crt")
    keys = {name: Ed25519PrivateKey.generate() for name in ("mail", "again", "calendar", "foreign", "pinned", "delegate")}
    names = {**{name: identity_name() for name in keys}, "delegate": "hold-delegate"}
    member, second, outsider = (str(uuid4()) for _ in range(3))

    def policy(groups=("members",), members=(member, second), organization=(ACTION, CALENDAR_ACTION), group_allow=(), group_deny=(),
               entitled=True, deny=False, extra=0):
        rules = [{"groupId": "members", "action": CALENDAR_ACTION, "resource": route(CALENDAR, CALENDAR_ROUTE), "effect": "allow"}]
        if entitled:
            rules.append({"groupId": "members", "action": ACTION, "resource": route(PLUGIN, ROUTE), "effect": "allow"})
        if deny:
            rules.append({"actorId": member, "action": ACTION, "resource": route(PLUGIN, ROUTE), "effect": "deny"})
        everyone = {item: {"groupIds": list(groups) if item == member else ["members"], "scopes": {}} for item in members}
        return {"organization": {"allow": list(organization)},
                "groups": {"members": {"allow": list(group_allow), "deny": list(group_deny)}, "others": {}},
                "members": {**everyone, outsider: {"groupIds": [], "scopes": {}},
                            **{str(uuid4()): {"groupIds": [], "scopes": {}} for _ in range(extra)}}, "entitlements": rules}

    with tempfile.TemporaryDirectory() as work:
        folder = Path(work)
        for role in ("migration", "runtime"):
            (folder / role).write_text(database(role))
        (folder / "pinned.pem").write_text(pem(keys["pinned"]))
        (folder / "delegate.pem").write_text(pem(keys["delegate"]))
        (folder / "trust.json").write_text(json.dumps({
            names["pinned"]: {"public_key_file": str(folder / "pinned.pem"), "scopes": [SCOPE]},
            names["delegate"]: {"public_key_file": str(folder / "delegate.pem"), "scopes": ["authorization:check"]}}))
        (folder / "sharing-admission.json").write_text(json.dumps([
            {"issuer": names["pinned"], "route": route(PLUGIN, ROUTE), "action": ACTION, "resourceType": "mailbox"}]))
        (folder / "identity.key").write_bytes(Ed25519PrivateKey.generate().private_bytes(Encoding.PEM, PrivateFormat.PKCS8, NoEncryption()))
        (folder / "cursor.key").write_bytes(os.urandom(32))
        admin = dict(os.environ, FP_DATABASE_URL_FILE=str(folder / "migration"))
        subprocess.run([executable, "migrate"], env=admin, check=True)
        for name in ("pinned", "delegate"):
            subprocess.run([executable, "workload-key", "admit", "fixture", names[name], str(folder / f"{name}.pem")], env=admin, check=True)
        db = psycopg.connect(database("migration"), autocommit=True)
        revision = 0

        def install(*arguments, **change):
            nonlocal revision
            (folder / "policy.json").write_text(json.dumps(policy(**change)))
            subprocess.run([executable, "install-policy", "fixture", ORG, str(revision), str(folder / "policy.json"), *arguments],
                           env=admin, check=True, stdout=subprocess.DEVNULL)
            revision += 1

        def enroll(name, plugin, organization=ORG):
            assert db.execute("SELECT admit_controller_workload_key(%s,%s,'authorization:sharing-directory',%s,%s,'fixture')",
                              (names[name], "".join(pem(keys[name]).split()), organization, plugin)).fetchone() == ("ADMITTED",)

        install()
        enroll("mail", PLUGIN)
        enroll("calendar", CALENDAR)
        enroll("foreign", PLUGIN, "elsewhere")
        server = ThreadingHTTPServer(("127.0.0.1", 9443), Identity)
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain("/fixture/tls.crt", "/fixture/tls.key")
        server.socket = context.wrap_socket(server.socket, server_side=True)
        threading.Thread(target=server.serve_forever, daemon=True).start()

        def ask(path, body, name="mail"):
            raw, now = json.dumps({"organizationId": ORG, **body}).encode(), int(time.time())
            proof = token(keys[name], {"iss": names[name], "sub": names[name], "aud": "fp.authorization", "iat": now, "nbf": now,
                                       "exp": now + 5, "jti": str(uuid4()), "scope": SCOPE,
                                       "command_digest": encode(sha256(raw).digest()).decode()})
            request = Request(BASE + path, data=raw, method="POST",
                              headers={"Authorization": f"Bearer {proof}", "Content-Type": "application/json"})
            try:
                with urlopen(request, context=tls, timeout=8) as response:
                    return response.status, json.load(response)
            except HTTPError as response:
                return response.status, json.load(response)

        def opening(members, name="mail", **body):
            target = {"action": CALENDAR_ACTION, "routeId": CALENDAR_ROUTE} if name == "calendar" else {"action": ACTION, "routeId": ROUTE}
            return ask(HOLDS, {**target, "capabilityVersion": "1.0.0", "memberIds": members, **body}, name)

        def hold(*members, name="mail"):
            status, reply = opening(list(members), name)
            assert status == 200, (status, reply)
            return {item["memberId"]: item["holdId"] for item in reply["holds"]}

        def states(*holds, name="mail"):
            status, reply = ask(HOLDS + "/check", {"holdIds": list(holds)}, name)
            assert status == 200, (status, reply)
            assert [item["holdId"] for item in reply["holds"]] == list(holds)
            return [item["state"] for item in reply["holds"]]

        @contextmanager
        def service(ceiling=(ACTION, CALENDAR_ACTION), mark="0f" * 32):
            (folder / "ceiling.json").write_text(json.dumps({"allow": list(ceiling)}))
            env = dict(os.environ, FP_DATABASE_URL_FILE=str(folder / "runtime"), FP_WORKLOAD_TRUST_FILE=str(folder / "trust.json"),
                       FP_INSTALLATION_CEILING_FILE=str(folder / "ceiling.json"),
                       FP_SHARING_DIRECTORY_ADMISSION_FILE=str(folder / "sharing-admission.json"),
                       FP_SHARING_IDENTITY_ORIGIN="https://localhost:9443/", FP_SHARING_IDENTITY_CA_FILE="/fixture/ca.crt",
                       FP_SHARING_IDENTITY_KEY_FILE=str(folder / "identity.key"), FP_SHARING_CURSOR_KEY_FILE=str(folder / "cursor.key"),
                       FP_DATA_MARK=mark)
            with subprocess.Popen([executable], env=env) as process:
                try:
                    for _ in range(100):
                        assert process.poll() is None
                        try:
                            urlopen(BASE + "/health/ready", context=tls, timeout=2)
                            # Until every hold was compared with the ceiling, there is no answer.
                            if not mark or ask(HOLDS + "/check", {"holdIds": [str(uuid4())]})[0] == 200:
                                break
                        except (URLError, ConnectionError):
                            pass
                        time.sleep(.05)
                    else:
                        raise AssertionError("readiness timeout")
                    yield
                finally:
                    process.terminate()
                    process.wait(10)

        with service():
            mine = hold(member, second, outsider, str(uuid4()))
            assert set(mine) == {member, second} and hold(second, member) == mine
            theirs = hold(member, name="calendar")
            assert states(mine[member], theirs[member], str(uuid4())) == ["standing", "unknown", "unknown"]
            assert states(theirs[member], name="calendar") == ["standing"]
            assert opening([member], "pinned")[0] == opening([member], "foreign")[0] == 403
            assert ask(HOLDS + "/check", {"holdIds": [mine[member]]}, "foreign")[0] == 403
            assert opening([member] * 2)[0] == opening([])[0] == ask(HOLDS + "/check", {"holdIds": []})[0] == 400
            assert ask(HOLDS + "/check", {"holdIds": [mine[member]], "pluginId": CALENDAR})[0] == 400
            print("PASS a member with access has one hold for each application, and another application's hold is unknown")

            def account():
                Identity.disabled = {member}
                Identity.counts = {**Identity.counts, member: Identity.counts.get(member, 0) + 1}

            def enable():
                Identity.disabled = set()

            ended = []
            for label, withdraw, restore, everywhere in (
                ("membership", lambda: install(members=(second,)), install, True),
                ("group membership", lambda: install(groups=("others",)), install, True),
                ("the group's grant", lambda: install(entitled=False), install, False),
                ("an explicit denial", lambda: install(deny=True), install, False),
                ("the group's denial", lambda: install(group_deny=(ACTION,)), install, False),
                ("the organization's permission", lambda: install(organization=(CALENDAR_ACTION,)), install, False),
                ("a disabled account", account, enable, True),
            ):
                before, before_theirs = hold(member, second), hold(member, name="calendar")
                withdraw()
                restore()
                # Only this application asks. The other one must not lose the change by that.
                others = "ended" if label in ("the group's grant", "the group's denial", "the organization's permission") else "standing"
                assert states(before[member], before[second]) == ["ended", others], label
                assert states(before_theirs[member], name="calendar") == ["ended" if everywhere else "standing"], label
                after = hold(member)
                assert after[member] != before[member] and states(after[member]) == ["standing"], label
                ended.append(before[member])
            assert states(*ended) == ["ended"] * len(ended)
            print("PASS every loss of access ends the hold for each application, also when the member has it again, and it stays ended")

            before, before_theirs = hold(member, second), hold(member, name="calendar")
            withdrawn = lambda: (install(groups=("others",)), account())
            withdrawn()
            assert states(before[member]) == ["ended"] and hold(member, second) == {second: before[second]}
            install()
            enable()
            print("PASS a member without access gets no hold")

            before = hold(member, second)
            install(extra=3)
            install("Another name")
            install(organization=(ACTION, CALENDAR_ACTION, "org.fuzzypeanut.notes.use"))
            db.execute("UPDATE organization_policy SET appearance=NULL,revision=revision+1 WHERE organization_id=%s", (ORG,))
            revision += 1
            install(members=(member, second, str(uuid4())))
            db.execute("UPDATE workload_key_state SET withdrawn_at=clock_timestamp() WHERE issuer=%s", (names["mail"],))
            assert ask(HOLDS + "/check", {"holdIds": [before[member]]})[0] == 401
            enroll("again", PLUGIN)
            names["mail"], keys["mail"] = names["again"], keys["again"]
            assert states(before[member], before[second]) == ["standing"] * 2 and hold(member, second) == before
            print("PASS changes for others, and an application that was disabled and enabled, end no hold")

            for _ in range(70):
                db.execute("UPDATE organization_policy SET snapshot=jsonb_set(snapshot,'{members}',(snapshot->'members')||jsonb_build_object(%s::text,"
                           "'{\"groupIds\":[],\"scopes\":{}}'::jsonb)),revision=revision+1 WHERE organization_id=%s", (str(uuid4()), ORG))
                revision += 1
            answers = []
            while not answers or answers[-1][0] != 200:
                answers.append(ask(HOLDS + "/check", {"holdIds": [before[member]]}))
                assert answers[-1][0] in (200, 503) and len(answers) < 10
            assert answers[0][0] == 503 and answers[-1][1]["holds"][0]["state"] == "standing"
            assert db.execute("SELECT count(*) FROM access_hold_policy").fetchone() == (0,)
            print("PASS a long list of changes is worked off in parts, without an answer before its end")

            Identity.status = 500
            assert ask(HOLDS + "/check", {"holdIds": [before[member]]})[0] == opening([member])[0] == 503
            Identity.status = 200
            snapshot = db.execute("SELECT snapshot FROM organization_policy WHERE organization_id=%s", (ORG,)).fetchone()[0]
            db.execute("UPDATE organization_policy SET snapshot='{}' WHERE organization_id=%s", (ORG,))
            assert ask(HOLDS + "/check", {"holdIds": [before[member]]})[0] == 503
            db.execute("UPDATE organization_policy SET snapshot=%s WHERE organization_id=%s", (json.dumps(snapshot), ORG))
            assert states(before[member]) == ["standing"]
            print("PASS while Identity or the policy cannot be read, nothing is decided")

            # A change that is not committed yet, and a question for a hold: one of them waits for the other.
            db.execute("UPDATE access_hold SET ended_at=clock_timestamp() WHERE ended_at IS NULL")
            with ThreadPoolExecutor(1) as pool, psycopg.connect(database("migration")) as change:
                change.execute("UPDATE organization_policy SET snapshot=%s,revision=revision+1 WHERE organization_id=%s",
                               (json.dumps(policy(entitled=False)), ORG))
                waiting = pool.submit(opening, [member])
                time.sleep(.5)
                assert not waiting.done()
                change.commit()
                revision += 1
                assert waiting.result() == (200, {"holds": []})
            install()
            lost = 0
            with ThreadPoolExecutor(4) as pool:
                for _ in range(8):
                    asked = [pool.submit(opening, [member]) for _ in range(4)]
                    install(entitled=False)
                    install()
                    given = {item["holdId"] for reply in asked for item in reply.result()[1].get("holds", [])}
                    now = hold(member)[member]
                    for state, item in zip(states(*given) if given else [], given):
                        # The one that stands was opened after the access came back, and is the one of now.
                        assert (state == "standing") == (item == now), (state, item, now)
                        lost += state == "ended"
            print(f"PASS a hold opened while the policy changes never outlives the change ({lost} ended)")
            # The events of PRD 0102, as the Registry reports them.
            def event(kind, installation):
                identifier = str(uuid4())
                for _ in range(2):  # The second report changes nothing.
                    assert db.execute("SELECT apply_permission_event(%s,%s,%s,%s,%s,%s,'{}','fixture')",
                                      (identifier, ORG, PLUGIN, kind, installation, [ACTION])).fetchone() == ("APPLIED",)

            before, theirs = hold(member, second), hold(member, name="calendar")
            event("uninstalled", 1)
            assert states(before[member], before[second]) == ["ended"] * 2 and hold(member) == {}
            assert states(theirs[member], name="calendar") == ["standing"]
            # Installed again with its data, and the administrator lets the earlier access return.
            current = db.execute("SELECT revision FROM organization_policy WHERE organization_id=%s", (ORG,)).fetchone()[0]
            assert db.execute("SELECT decide_set_aside(%s,%s,%s,%s,%s,%s,%s)", (
                ORG, outsider, str(uuid4()), json.dumps({"kind": "decideSetAside", "plugin": PLUGIN, "actions": [ACTION], "restore": True}),
                current, int(time.time()) + 30, current)).fetchone() == (current + 1,)
            returned = hold(member)
            assert states(before[member], before[second], returned[member]) == ["ended", "ended", "standing"]
            print("PASS access that returns after a new installation does not revive a hold of the earlier one")
            event("uninstalled", 2)
            event("purged", 2)
            assert states(before[member], before[second], returned[member]) == ["unknown"] * 3
            assert db.execute("SELECT count(*) FROM access_hold WHERE organization_id=%s AND plugin_id=%s", (ORG, PLUGIN)).fetchone() == (0,)
            assert states(theirs[member], name="calendar") == ["standing"]
            revision = db.execute("SELECT revision FROM organization_policy WHERE organization_id=%s", (ORG,)).fetchone()[0]
            install()
            after = hold(member)
            assert after[member] != before[member] and states(after[member]) == ["standing"]
            print("PASS an uninstallation ends the holds of that application, and a purge deletes them, and of no other one")
            before = hold(member, second)

            def ordinary():
                """How long a member's own request waits for its decision."""
                now = int(time.time())
                proof = token(keys["delegate"], {
                    "iss": names["delegate"], "sub": second, "aud": "fp.authorization", "iat": now, "nbf": now, "exp": now + 5,
                    "jti": str(uuid4()), "scope": "authorization:check", "organization_id": ORG, "action": ACTION,
                    "resource_owner": PLUGIN, "resource_type": "platform.route", "resource_id": ROUTE, "capability_version": "1.0.0"})
                request = Request(BASE + "/api/v1/authorization/check", method="POST",
                                  data=json.dumps({"organizationId": ORG, "action": ACTION, "resource": route(PLUGIN, ROUTE)}).encode(),
                                  headers={"Authorization": f"Bearer {proof}", "Content-Type": "application/json"})
                started = time.monotonic()
                with urlopen(request, context=tls, timeout=8) as response:
                    assert json.load(response)["decision"] == "allow"
                return time.monotonic() - started

            theirs = hold(member, name="calendar")
            with ThreadPoolExecutor(16) as pool, psycopg.connect(database("migration")) as change:
                install(extra=1)
                change.execute("SELECT FROM organization_policy WHERE organization_id=%s FOR UPDATE", (ORG,))
                asked = [pool.submit(opening, [member], name) for name in ("mail", "calendar") for _ in range(8)]
                time.sleep(.4)
                assert not all(question.done() for question in asked)
                longest = max(ordinary() for _ in range(5))
                change.rollback()
                assert {question.result()[0] for question in asked} <= {200, 503}
            assert longest < .5, longest
            assert states(before[member]) == ["standing"] == states(theirs[member], name="calendar")
            print(f"PASS 16 questions that wait for a change of the policy do not hold up a member's request ({longest * 1000:.0f} ms)")

        with service():
            assert states(before[member]) == ["standing"] and hold(member) == {member: before[member]}
        with service(ceiling=(CALENDAR_ACTION,)):
            pass
        with service():
            assert states(before[member]) == ["ended"]
            before = hold(member)
        with service(mark=""):
            assert ask(HOLDS + "/check", {"holdIds": [before[member]]})[0] == opening([member])[0] == 503
        with service(mark="1e" * 32):
            assert states(before[member]) == ["ended"]
            assert states(hold(member)[member]) == ["standing"]
        print("PASS a restart ends no hold, but a narrower ceiling and older data do, and without a mark there is no answer")
        # VACUUM locks a table against every request to give its empty pages back. It must leave them alone.
        db.execute("TRUNCATE service_call,service_call_rate,service_event,access_hold_policy")
        filled = {
            "service_call": "INSERT INTO service_call(call_id,issuer,public_key,jti,organization_id,caller,depth,method,content_digest) "
                            "SELECT gen_random_uuid(),'fixture','key',gen_random_uuid(),'holding','fixture',1,'GET','digest'",
            "service_call_rate": "INSERT INTO service_call_rate SELECT 'holding','subject '||number,now(),1",
            "service_event": "INSERT INTO service_event(organization_id,action,consumer) SELECT 'holding','fixture','fixture'",
            # Random text, so that PostgreSQL cannot compress it and stores it in the second table.
            "access_hold_policy": "INSERT INTO access_hold_policy(organization_id,snapshot) SELECT 'holding',(SELECT "
                                  "jsonb_agg(md5(random()::text||part)) FROM generate_series(1,100) part)"}
        for table, statement in filled.items():
            db.execute(f"{statement} FROM generate_series(1,3000) number")
            db.execute(f"DELETE FROM {table}")
            main, second = db.execute("SELECT oid,reltoastrelid FROM pg_class WHERE oid=%s::regclass", (table,)).fetchone()
            parts = [main, second] if table == "access_hold_policy" else [main]
            sizes = []
            for options in ("", "(TRUNCATE true) "):
                db.execute(f"VACUUM {options}{table}")
                sizes.append([db.execute("SELECT pg_relation_size(%s::oid::regclass)", (part,)).fetchone()[0] for part in parts])
            # The second one, which gives them back on demand, shows that there was something to give back.
            assert min(sizes[0]) > 100_000 and max(sizes[1]) == 0, (table, sizes)
        print("PASS VACUUM leaves the empty pages of the tables that calls and changes of a policy write to")
        db.close()
        server.shutdown()


if __name__ == "__main__":
    main()
