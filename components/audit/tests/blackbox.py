"""HTTP/TLS, PostgreSQL and independent-checkpoint tests for the Rust audit executable."""
from base64 import urlsafe_b64decode, urlsafe_b64encode
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
from pathlib import Path
import socket
import ssl
import subprocess
import tempfile
from threading import Event
import time
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, urlopen
from uuid import uuid4

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
import given_up
import psycopg

BASE = "https://localhost:8443"
RECORDS = "/api/v1/audit/records"
MIGRATOR = "fp_audit_migration"
RUNTIME = "fp_audit_runtime"


def enc(value):
    return urlsafe_b64encode(value).rstrip(b"=")


def make_token(key, fields, **overrides):
    now = int(time.time())
    claims = {"iss":"fixture", "aud":"fp.audit", "sub":"actor", "iat":now, "nbf":now,
              "exp":now + 5, "jti":str(uuid4()), **fields, **overrides}
    data = enc(b'{"alg":"EdDSA","typ":"JWT"}') + b"." + enc(json.dumps(claims).encode())
    return (data + b"." + enc(key.sign(data))).decode()


def runtime_url(role, password):
    return f"postgresql://{role}:{password}@postgres/fp_audit?sslmode=verify-full&sslrootcert=/fixture/ca.crt"


def http(tls, path, token=None, event=None):
    headers = {"Authorization":"Bearer " + token} if token else {}
    data = None if event is None else json.dumps(event).encode()
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = Request(BASE + path, data=data, headers=headers)
    try:
        with urlopen(req, context=tls, timeout=5) as res:
            return res.status, json.load(res)
    except HTTPError as err:
        return err.status, json.load(err)


def ready(proc, tls):
    for _ in range(80):
        assert proc.poll() is None, "audit process exited during startup"
        try:
            if http(tls, "/health/ready")[0] == 200:
                return
        except OSError:
            pass
        time.sleep(0.05)
    raise AssertionError("readiness timeout")


def make_event(org):
    return {"id":str(uuid4()), "organizationId":org, "actorId":"actor", "action":"test.write",
            "outcome":"success", "target":str(uuid4()),
            "occurredAt":datetime.now(timezone.utc).isoformat(), "requestId":str(uuid4())}


def snapshot(proc):
    pid = proc.pid
    fields = {}
    for line in Path(f"/proc/{pid}/status").read_text().splitlines():
        if line.startswith(("VmRSS:", "VmHWM:")):
            name, value = line.split(":")
            fields[name + "_KiB"] = int(value.split()[0])
    ticks = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
    fields["cpu_seconds"] = (int(ticks[11]) + int(ticks[12])) / os.sysconf("SC_CLK_TCK")
    return fields


def main():
    executable = "/app/fp-audit"
    runtime = runtime_url(RUNTIME, Path("/fixture/first-runtime").read_text().strip())
    migrator = runtime_url(MIGRATOR, Path("/fixture/first-migration").read_text().strip())
    org = "rq01-" + uuid4().hex
    tls = ssl.create_default_context(cafile="/fixture/ca.crt")
    key = Ed25519PrivateKey.generate()
    with tempfile.TemporaryDirectory() as work:
        folder = Path(work)
        url = folder / "db-url"
        conf = folder / "trust.json"
        pub = folder / "fixture.pem"
        pub.write_bytes(key.public_key().public_bytes(
            serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo))
        conf.write_text(json.dumps({"fixture":{"public_key_file":str(pub),"scopes":["audit:read","audit:write","audit:diagnosis","audit:own-diagnoses"]}}))
        env = dict(os.environ, FP_DATABASE_URL_FILE=str(url), FP_WORKLOAD_TRUST_FILE=str(conf))
        url.write_text(migrator)
        for _ in range(2):
            subprocess.run([executable, "migrate"], env=env, check=True)
        subprocess.run([executable, "workload-key", "admit", "fixture", "fixture", str(pub)], env=env, check=True)
        url.write_text(runtime)
        custody_env = env
        if os.environ.get("FP_TEST_CUSTODY") == "1":
            custody = runtime_url("fp_audit_custodian", Path("/fixture/second-runtime").read_text().strip())
            with psycopg.connect(migrator, autocommit=True) as db:
                db.execute("GRANT USAGE ON SCHEMA public TO fp_audit_custodian")
                db.execute("GRANT SELECT ON audit_record TO fp_audit_custodian")
            with psycopg.connect(custody, autocommit=True) as db:
                assert db.execute("SELECT count(*) FROM audit_record").fetchone() is not None
                try:
                    db.execute("UPDATE audit_record SET sequence=sequence WHERE false")
                except psycopg.errors.InsufficientPrivilege:
                    pass
                else:
                    raise AssertionError("checkpoint reader can mutate ledger")
            custody_url = folder / "custody-url"
            custody_url.write_text(custody)
            custody_env = dict(env, FP_DATABASE_URL_FILE=str(custody_url))
            print("PASS checkpoint custodian has an independent read-only PostgreSQL credential")
        def spawn():
            start = time.monotonic()
            proc = subprocess.Popen([executable], env=env)
            ready(proc, tls)
            return proc, round((time.monotonic() - start)*1000, 2)
        proc, first = spawn()
        def stop():
            proc.terminate()
            proc.wait(timeout=5)

        def write(event, **override):
            token = make_token(key, {"scope":"audit:write", "organization_id":org,
                "action":event["action"], "target":event["target"], "event_id":event["id"]}, **override)
            return http(tls, RECORDS, token, event)

        def query(target=org, **params):
            token = make_token(key, {"scope":"audit:read", "organization_id":org})
            return http(tls, RECORDS + "?" + urlencode({"organizationId":target, **params}), token)

        try:
            given_up.check(8443, "/fixture/ca.crt", migrator, "audit_record")
            with socket.create_connection(("localhost", 8443), timeout=2) as connection:
                connection.sendall(b"GET /health/live HTTP/1.1\r\nHost: localhost\r\n\r\n")
                try:
                    assert not connection.recv(32).startswith(b"HTTP/")
                except ConnectionResetError:
                    pass
            try:
                http(ssl.create_default_context(), "/health/live")
            except OSError as error:
                assert isinstance(getattr(error, "reason", None), ssl.SSLCertVerificationError)
            else:
                raise AssertionError("untrusted audit certificate accepted")
            assert http(tls, RECORDS)[0] == 401
            event = make_event(org)
            # Diagnosis writers cannot post generic events or arbitrary payloads. The
            # self projection only accepts the member and organization in its proof.
            history = "/internal/v1/audit/settings-diagnoses"
            actor, member, disclosure = str(uuid4()), str(uuid4()), str(uuid4())
            app = "org.example.notes"
            proof = make_token(key, {"scope":"audit:diagnosis","organization_id":"org-history",
                "sub":actor,"target":member,"application_id":app,"jti":disclosure})
            mine = make_token(key, {"scope":"audit:own-diagnoses","organization_id":"org-history","sub":member})
            assert http(tls, history, mine, {})[0] == 401
            assert http(tls, RECORDS, proof, event)[0] == 401
            assert http(tls, history, proof)[0] == 401
            assert http(tls, RECORDS+"?organizationId=org-history", mine)[0] == 401
            assert http(tls, history, proof, {}) == (200, {"id":disclosure})
            assert http(tls, history, proof, {}) == (200, {"id":disclosure})
            assert http(tls, history+"?target="+actor, mine)[0] == 400
            code, result = http(tls, history, mine)
            assert code == 200 and result["before"] is None
            row, = result["items"]
            assert row == {"actorId":actor,"applicationId":app,"occurredAt":row["occurredAt"]}
            for tenant, account in (("org-history",actor),("other",member)):
                token = make_token(key, {"scope":"audit:own-diagnoses","organization_id":tenant,"sub":account})
                assert http(tls, history, token) == (200, {"items":[],"before":None})
            reader = make_token(key, {"scope":"audit:read","organization_id":"org-history"})
            record, = http(tls, RECORDS+"?organizationId=org-history", reader)[1]["items"]
            assert record == {**row,"id":disclosure,"requestId":disclosure,"target":member,"outcome":"success",
                              "organizationId":"org-history","action":"settings.diagnosis"}, record
            assert write({**event,"action":"settings.diagnosis"})[0] == 400
            assert write({**event,"applicationId":app})[0] == 400
            assert write({**event,"testId":app+".tags"})[0] == 400
            # Grants between applications name their two sides, a refused call its code. No other action has these fields.
            sides = {"consumer":"org.example.mail","provider":"org.example.desk"}
            granted = {**make_event("org-services"), "action":"fp.services.grant.confirm", **sides}
            refused = {**make_event("org-services"), "action":"fp.services.call", "outcome":"denied", "code":"GRANT_WITHDRAWN"}
            services = lambda item: write(item, organization_id="org-services")
            for item in (granted, refused):
                assert services(item)[0] == 201 and services(item)[0] == 200
                assert services({**item,"action":"test.write","id":str(uuid4())})[0] == 400
            assert services({**granted,"consumer":"org.example.other"})[0] == 409
            assert services({**granted,"id":str(uuid4()),"provider":"not an identifier"})[0] == 400
            print("PASS a grant record names both applications, and only a grant record")
            # A diagnostic test names its setting, for the member and the audit reader. A view names none.
            tested = str(uuid4())
            claims = {"scope":"audit:diagnosis","organization_id":"org-history","sub":actor,"target":member,
                      "application_id":app,"jti":tested}
            assert http(tls, history, make_token(key, {**claims,"test_id":"not an identifier"}), {})[0] == 400
            assert http(tls, history, make_token(key, {**claims,"test_id":app+".tags"}), {}) == (200, {"id":tested})
            newest, oldest = http(tls, history, mine)[1]["items"]
            assert newest == {"actorId":actor,"applicationId":app,"testId":app+".tags","occurredAt":newest["occurredAt"]}
            assert oldest == row
            view, test = http(tls, RECORDS+"?organizationId=org-history", reader)[1]["items"]
            assert view == record and test["testId"] == app+".tags" and test["action"] == "settings.diagnosis"
            print("PASS one durable settings disclosure, replay, reserved event shape and isolated member history")
            assert write(event, aud="other")[0] == 401
            assert write(event, exp=1)[0] == 401
            assert write(event, scope="audit:write admin")[0] == 401
            assert write(event, organization_id="other")[0] == 403
            assert write(event, sub="different")[0] == 403
            assert write(event, event_id=str(uuid4()))[0] == 403
            assert write(event, target="different")[0] == 403
            assert write(event, exp=int(time.time())+30)[0] == 401
            assert write({**event, "secret":"not-accepted"})[0] == 400
            forged = make_token(Ed25519PrivateKey.generate(), {"scope":"audit:read","organization_id":org})
            assert http(tls, RECORDS+"?organizationId="+org, forged)[0] == 401
            assert write(event) == (201, {"sequence":1})
            assert write(event) == (200, {"sequence":1})
            assert write({**event, "outcome":"failure"})[0] == 409
            assert query("other")[0] == 403
            assert query(limit=0)[0] == 400
            assert query(limit=101)[0] == 400
            with ThreadPoolExecutor(max_workers=6) as pool:
                duplicate = make_event(org)
                statuses = sorted(pool.map(lambda _: write(duplicate)[0], range(6)))
                assert statuses == [200]*5 + [201], statuses
            assert query(limit=1)[1]["nextSequence"] == 1
            assert query(after=1)[1]["items"][0]["id"] == duplicate["id"]
            with psycopg.connect(runtime, autocommit=True) as db:
                for cmd in ("UPDATE audit_record SET issuer='other'", "DELETE FROM audit_record", "TRUNCATE audit_record"):
                    try:
                        db.execute(cmd)
                    except psycopg.errors.InsufficientPrivilege:
                        continue
                    raise AssertionError("runtime allowed ledger mutation")
            anchor = folder / "externally-retained-checkpoint"
            exported = subprocess.check_output([executable, "checkpoint", org], env=env)
            anchor.write_bytes(exported)
            subprocess.run([executable, "verify", org, str(anchor)], env=env, check=True, capture_output=True)
            anchor_key = Ed25519PrivateKey.generate()
            private_key, public_key = folder / "anchor-key", folder / "anchor-public-key"
            private_key.touch(mode=0o600)
            private_key.write_bytes(anchor_key.private_bytes(
                serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
            public_key.write_bytes(anchor_key.public_key().public_bytes(
                serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo))
            signed_anchor = folder / "signed-anchor"
            signed_anchor.write_bytes(subprocess.check_output(
                [executable, "sign-checkpoint", org, str(private_key)], env=custody_env))
            verify_signed = [executable, "verify-signed", org, str(signed_anchor)]
            assert subprocess.check_output([*verify_signed, str(public_key)], env=env) == exported
            assert subprocess.run([*verify_signed, str(pub)], env=env, capture_output=True).returncode != 0
            advance = [executable, "advance-checkpoint", org, str(private_key), str(signed_anchor), str(public_key)]
            assert subprocess.run(advance, env=custody_env, capture_output=True).returncode != 0
            assert write(make_event(org))[0] == 201
            with psycopg.connect(migrator, autocommit=True) as db:
                db.execute("UPDATE audit_record SET received_at=now()-interval '91 days' "
                           "WHERE organization=%s AND sequence=1", (org,))
                candidate = lambda: db.execute("SELECT audit_expiry_candidate(%s)", (org,)).fetchone()[0]
                assert candidate() == 1
                hold = uuid4()
                db.execute("SELECT audit_establish_hold(%s,%s)", (org,hold))
                assert candidate() is None
                db.execute("SELECT audit_release_hold(%s,%s)", (org,hold))
                assert candidate() == 1
                db.execute("SELECT audit_set_retention(%s,NULL)", (org,))
                assert candidate() is None
                db.execute("SELECT audit_set_retention(%s,7)", (org,))
                assert candidate() == 1
                assert db.execute("SELECT count(*) FROM audit_retention_journal WHERE organization=%s",
                                  (org,)).fetchone()[0] == 4
            with psycopg.connect(runtime, autocommit=True) as db:
                for cmd in ("SELECT audit_set_retention('fixture',9)",
                            "SELECT audit_expiry_candidate('fixture')", "SELECT * FROM audit_retention_journal"):
                    try:
                        db.execute(cmd)
                    except psycopg.errors.InsufficientPrivilege:
                        continue
                    raise AssertionError("runtime received audit retention permission")
            print("PASS default and configurable expiry candidates, indefinite retention, hold precedence and journal isolation")
            successor = folder / "successor-anchor"
            successor.write_bytes(subprocess.check_output(advance, env=custody_env))
            verified = subprocess.check_output(
                [executable, "verify-signed", org, str(successor), str(public_key)], env=env)
            assert json.loads(verified)["sequence"] == json.loads(exported)["sequence"] + 1
            destination = folder / "destination"
            destination.mkdir()
            publish = [executable,"publish-local",org,str(successor),str(public_key),str(destination)]
            published = Path(subprocess.check_output(publish, env=custody_env).decode().strip())
            assert published.read_bytes() == successor.read_bytes()
            assert subprocess.run(publish, env=custody_env, capture_output=True).returncode != 0
            assert list(destination.iterdir()) == [published]
            print("PASS local checkpoint custody verifies then durably publishes without overwrite")
            # Simulate a privileged rewrite with a self-consistent digest chain.
            with psycopg.connect(migrator, autocommit=True) as db:
                rows = db.execute("SELECT sequence,issuer,payload FROM audit_record WHERE organization=%s ORDER BY sequence", (org,)).fetchall()
                old = []
                forced = bytes(32)
                original = bytes(32)
                for seq, issuer, item in rows:
                    serialized = json.dumps([org,seq,issuer,item], sort_keys=True, separators=(",",":")).encode()
                    original_digest = hashlib.sha256(original + serialized).digest()
                    old.append((item["outcome"], original, original_digest, seq))
                    original = original_digest
                    item["outcome"] = "denied"
                    encoded = json.dumps([org,seq,issuer,item], sort_keys=True, separators=(",",":")).encode()
                    modified = hashlib.sha256(forced + encoded).digest()
                    db.execute("UPDATE audit_record SET payload=%s::jsonb,prior_digest=%s,digest=%s WHERE organization=%s AND sequence=%s",
                               (json.dumps(item),forced,modified,org,seq))
                    forced = modified
                assert subprocess.run([executable, "verify", org, str(anchor)], env=env, capture_output=True).returncode != 0
                assert subprocess.run([*verify_signed, str(public_key)], env=env, capture_output=True).returncode != 0
                forged_successor = subprocess.run(advance, env=custody_env, capture_output=True)
                assert forged_successor.returncode != 0 and not forged_successor.stdout
                for outcome, prior, entry, seq in old:
                    db.execute("UPDATE audit_record SET payload=jsonb_set(payload,'{outcome}',to_jsonb(%s::text)),prior_digest=%s,digest=%s WHERE organization=%s AND sequence=%s",
                               (outcome,prior,entry,org,seq))
            stop()
            proc, warm = spawn()
            assert query(limit=1)[1]["items"][0]["id"] == event["id"]
            subprocess.run([executable, "verify", org, str(anchor)], env=env, check=True, capture_output=True)
            print("PASS private HTTPS, scoped proofs, malformed request, replay/conflict, concurrency, pagination, least privilege, external and signed checkpoint verification, rewrite detection and restart")
            # PRD 0018: filtered reads and bounded scoped export.
            scoped_org, other_org = org + "-filters", org + "-other"
            def write_as(organization, actor, action, occurred):
                item = {**make_event(organization), "actorId":actor, "action":action, "occurredAt":occurred}
                token = make_token(key, {"scope":"audit:write", "organization_id":organization, "action":action,
                    "target":item["target"], "event_id":item["id"]}, sub=actor)
                status, body = http(tls, RECORDS, token, item)
                assert status == 201, (status, body)
                return item["id"]
            other_id = write_as(other_org, "alice", "a.read", "2026-01-01T00:00:00Z")
            first = write_as(scoped_org, "alice", "a.read", "2026-01-01T00:00:00Z")
            second = write_as(scoped_org, "bob", "a.read", "2026-01-02T00:00:00+00:00")
            third = write_as(scoped_org, "alice", "a.write", "2026-01-03T00:00:00.250000Z")
            def scoped(path=RECORDS, organization=scoped_org, **params):
                token = make_token(key, {"scope":"audit:read", "organization_id":scoped_org})
                return http(tls, path + "?" + urlencode({"organizationId":organization, **params}), token)
            def ids(**params):
                status, body = scoped(**params)
                assert status == 200, (status, body, params)
                return [item["id"] for item in body["items"]], body["nextSequence"]
            assert ids() == ([first, second, third], None)
            assert ids(actorId="alice") == ([first, third], None)
            assert ids(action="a.read") == ([first, second], None)
            assert ids(actorId="alice", action="a.read") == ([first], None)
            assert ids(since="2026-01-02T00:00:00Z") == ([second, third], None)
            assert ids(until="2026-01-02T01:00:00+01:00") == ([first, second], None)
            assert ids(since="2026-01-02T00:00:00Z", until="2026-01-02T00:00:00Z") == ([second], None)
            assert ids(actorId="carol") == ([], None)
            page, cursor = ids(actorId="alice", limit=1)
            assert page == [first] and cursor == 1
            assert ids(actorId="alice", after=cursor) == ([third], None)
            for invalid in ({"actorId":""}, {"actorId":"a b"}, {"action":"x"*129}, {"since":"yesterday"},
                            {"until":"2026-01-02"}, {"since":"2026-01-03T00:00:00Z","until":"2026-01-02T00:00:00Z"},
                            {"since":"2026-01-02T00:00:00Z"+" "*60}, {"unknown":"1"}, {"after":"-1"}):
                assert scoped(**invalid)[0] == 400, invalid
            assert scoped(organization=other_org, actorId="alice")[0] == 403
            assert other_id not in ids(actorId="alice", action="a.read")[0]
            print("PASS actor, action and time filters return only the scoped organization's matching records in sequence order with paging and validation")
            def export(organization=scoped_org, token_org=None, **params):
                token = make_token(key, {"scope":"audit:read", "organization_id":token_org or organization})
                req = Request(BASE + RECORDS + "/export?" + urlencode({"organizationId":organization, **params}),
                              headers={"Authorization":"Bearer " + token})
                try:
                    with urlopen(req, context=tls, timeout=10) as res:
                        return res.status, res.headers, res.read()
                except HTTPError as err:
                    return err.status, err.headers, err.read()
            status, headers, body = export(actorId="alice")
            assert status == 200
            assert headers["Content-Type"] == "application/x-ndjson"
            assert headers["Content-Disposition"].startswith("attachment")
            assert headers["Cache-Control"] == "no-store" and headers["FP-Audit-Next-Sequence"] is None
            assert [json.loads(line)["id"] for line in body.decode().splitlines()] == [first, third]
            assert body.endswith(b"\n")
            assert export(limit=5)[0] == 400
            assert export(since="never")[0] == 400
            assert export(organization=other_org, token_org=scoped_org)[0] == 403
            assert http(tls, RECORDS + "/export?organizationId=" + scoped_org)[0] == 401
            # Bulk fixture rows, inserted by the migration owner, exercise both caps. Their digests are not a
            # valid chain; these organizations are never checkpointed.
            records_org, bytes_org = org + "-bulk-records", org + "-bulk-bytes"
            with psycopg.connect(migrator, autocommit=True) as db:
                for bulk, count, padding in ((records_org, 10_005, 0), (bytes_org, 9_000, 1000)):
                    db.execute("""INSERT INTO audit_record (organization,sequence,issuer,event_id,payload,prior_digest,digest)
                        SELECT %s, n, 'fixture', gen_random_uuid(),
                               jsonb_build_object('id',n,'organizationId',%s::text,'actorId','bulk','action','bulk.write',
                                   'target',repeat('t',%s),'occurredAt','2026-01-01T00:00:00Z'),
                               decode(repeat('00',32),'hex'), decode(repeat('00',32),'hex')
                        FROM generate_series(1,%s) AS n""", (bulk, bulk, padding, count))
            def bulk_export(organization, after=0):
                status, headers, body = export(organization, after=after)
                assert status == 200 and len(body) <= 8 * 1024 * 1024
                lines = [json.loads(line)["id"] for line in body.decode().splitlines()]
                cursor = headers["FP-Audit-Next-Sequence"]
                return lines, None if cursor is None else int(cursor)
            lines, cursor = bulk_export(records_org)
            assert lines == list(range(1, 10_001)) and cursor == 10_000
            assert bulk_export(records_org, cursor) == ([10_001, 10_002, 10_003, 10_004, 10_005], None)
            lines, cursor = bulk_export(bytes_org)
            assert 0 < len(lines) < 9_000 and lines == list(range(1, len(lines) + 1)) and cursor == len(lines)
            rest, final = bulk_export(bytes_org, cursor)
            assert rest == list(range(cursor + 1, 9_001)) and final is None
            print(f"PASS scoped export caps at 10,000 records and 8 MiB ({len(lines)} padded records), resumes without a gap and keeps tenant, proof and validation checks")
            # Two exports at once. A place is free again only when its answer has been sent.
            def opened():
                token = make_token(key, {"scope":"audit:read", "organization_id":bytes_org})
                return urlopen(Request(BASE + RECORDS + "/export?" + urlencode({"organizationId":bytes_org}),
                               headers={"Authorization":"Bearer " + token}), context=tls, timeout=10)
            held = [opened(), opened()]
            time.sleep(1)
            status, headers, body = export(records_org)
            assert (status, json.loads(body)["code"]) == (429, "EXPORT_LIMIT"), (status, body)
            assert ids() == ([first, second, third], None)
            assert len(held.pop().read()) > 7 * 1024 * 1024
            time.sleep(.5)
            assert bulk_export(records_org)[1] == 10_000
            held.pop().close()
            time.sleep(.5)
            held = [opened(), opened()]
            for answer in held: answer.close()
            print("PASS two exports at once, each until its answer has been sent or its reader is gone, beside ordinary reads")
            if os.environ.get("FP_TEST_CUSTODY") == "1":
                events = [make_event(org) for _ in range(4)]
                first_sequence = write(events[0])[1]["sequence"]
                for item in events[1:]:
                    assert write(item)[0] == 201
                with psycopg.connect(migrator, autocommit=True) as db:
                    db.execute("UPDATE audit_record SET received_at=now()-interval '91 days' "
                               "WHERE organization=%s AND sequence<=%s", (org, first_sequence))
                    db.execute("GRANT EXECUTE ON FUNCTION audit_expiry_candidate(varchar), "
                               "audit_retention_days(varchar) TO fp_audit_custodian")
                    for role, function in (("fp_audit_expirer", "audit_apply_expiration(varchar,bigint,bigint,bytea,bigint,bytea,integer,uuid,bytea)"),
                                           ("fp_audit_purger", "audit_apply_manual_purge(varchar,bigint,bigint,bytea,bigint,bytea,integer,uuid,bytea)"),
                                           ("fp_audit_archiver", "audit_log_archive(varchar,uuid,bytea)")):
                        db.execute(f"GRANT USAGE ON SCHEMA public TO {role}")
                        db.execute(f"GRANT SELECT ON audit_record TO {role}")
                        db.execute(f"GRANT EXECUTE ON FUNCTION {function} TO {role}")
                def operator_env(role):
                    config = folder / role
                    config.write_text(runtime_url(f"fp_audit_{role}", Path("/fixture/second-runtime").read_text().strip()))
                    return dict(env, FP_DATABASE_URL_FILE=str(config))
                archive_env = operator_env("archiver")
                expirer = operator_env("expirer")
                purger = operator_env("purger")
                def cli(arguments, environment, success=True):
                    result = subprocess.run([executable, *map(str, arguments)], env=environment,
                                            text=True, capture_output=True)
                    assert (result.returncode == 0) == success, result.stderr
                    return result.stdout.strip()
                checkpoint = folder / "retention-checkpoint"
                checkpoint.write_text(cli(["sign-checkpoint", org, private_key], custody_env))
                archive = folder / "archive.jsonl"
                archive_command = ["archive", org, checkpoint, public_key, "-", uuid4(), archive]
                cli(archive_command, env, False)
                assert not archive.exists()
                cli(archive_command, archive_env)
                cli(archive_command, archive_env)
                assert len(archive.read_text().splitlines()) == first_sequence + 3
                expiry = folder / "expiry.jws"
                expiry_id = cli(["sign-retention", org, "expire", checkpoint, public_key, private_key, expiry, "-"],
                                custody_env)
                apply = ["apply-retention", expiry, public_key, destination, "-", "-"]
                cli(apply, env, False)
                hold = uuid4()
                with psycopg.connect(migrator, autocommit=True) as db:
                    db.execute("SELECT audit_establish_hold(%s,%s)", (org, hold))
                    cli(apply, expirer, False)
                    assert (destination / f"{expiry_id}.jws").read_bytes() == expiry.read_bytes()
                    db.execute("SELECT audit_release_hold(%s,%s)", (org, hold))
                    assert db.execute("SELECT min(sequence) FROM audit_record WHERE organization=%s", (org,)).fetchone()[0] == 1
                def until(condition, seconds=20):
                    limit = time.monotonic() + seconds
                    while not condition():
                        assert time.monotonic() < limit, "the overlap did not come about"
                        time.sleep(.01)
                def started(arguments, environment):
                    return subprocess.Popen([executable, *map(str, arguments)], env=environment, text=True,
                                            stdout=subprocess.PIPE, stderr=subprocess.PIPE)
                def succeeded(run):
                    _, error = run.communicate(timeout=40)
                    assert run.returncode == 0, error
                # Two runs with the same evidence. The other one applies it after this one has seen the whole ledger and
                # before it checks that ledger: PostgreSQL grants the table in the order of the requests.
                boundary = json.loads(urlsafe_b64decode(expiry.read_text().split(".")[1] + "=="))
                with psycopg.connect(migrator) as holder, psycopg.connect(migrator) as other, \
                        psycopg.connect(migrator, autocommit=True) as watch, ThreadPoolExecutor(max_workers=1) as pool:
                    waiting = lambda: watch.execute("SELECT count(*) FROM pg_locks WHERE NOT granted "
                                                    "AND relation='audit_record'::regclass").fetchone()[0]
                    holder.execute("LOCK TABLE audit_record IN ACCESS EXCLUSIVE MODE")
                    run = started(apply, expirer)
                    until(lambda: waiting() == 1)
                    other.execute("SET LOCAL synchronous_commit=off")
                    locked = pool.submit(other.execute, "LOCK TABLE audit_record IN ACCESS EXCLUSIVE MODE")
                    until(lambda: waiting() == 2)
                    holder.rollback()
                    locked.result(timeout=20)
                    other.execute("SELECT audit_apply_expiration(%s,%s,%s,%s,%s,%s,%s,%s,%s)", (
                        org, boundary["first"], boundary["through"]["sequence"], bytes.fromhex(boundary["through"]["digest"]),
                        boundary["checkpoint"]["sequence"], bytes.fromhex(boundary["checkpoint"]["digest"]),
                        boundary["retentionDays"], boundary["operation"], hashlib.sha256(expiry.read_bytes()).digest()))
                    other.commit()
                    succeeded(run)
                cli(apply, expirer)
                with psycopg.connect(runtime, autocommit=True) as db:
                    for statement in ("DELETE FROM audit_retired_event", "UPDATE audit_prune_boundary SET sequence=1",
                                      "UPDATE audit_retention_journal SET action='altered'"):
                        try:
                            db.execute(statement)
                        except psycopg.errors.InsufficientPrivilege:
                            continue
                        raise AssertionError(f"runtime can change retention metadata: {statement}")
                assert write(events[0])[0] == 200
                manual = folder / "manual.jws"
                manual_id = cli(["sign-retention", org, first_sequence + 1, checkpoint, public_key, private_key,
                                 manual, expiry], custody_env)
                manual_command = ["apply-retention", manual, public_key, destination, expiry]
                cli([*manual_command, "-"], purger, False)
                cli([*manual_command, manual_id], expirer, False)
                # Two runs that both saw the whole ledger, and then wait longer than a request may.
                with psycopg.connect(migrator) as holder, psycopg.connect(migrator, autocommit=True) as watch:
                    holder.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s,0))", (org,))
                    runs = [started([*manual_command, manual_id], purger) for _ in range(2)]
                    until(lambda: watch.execute("SELECT count(*) FROM pg_locks WHERE NOT granted "
                                                "AND locktype='advisory'").fetchone()[0] == 2)
                    time.sleep(2)
                    holder.rollback()
                    for run in runs: succeeded(run)
                verify_retained = ["verify-retained", manual, public_key]
                assert json.loads(cli(verify_retained, custody_env))["sequence"] == first_sequence + 3
                cli(["verify-retained", expiry, public_key], custody_env, False)
                with psycopg.connect(migrator, autocommit=True) as db:
                    assert db.execute("SELECT min(sequence) FROM audit_record WHERE organization=%s", (org,)).fetchone()[0] == first_sequence + 2
                    for action in ("archive", "expire", "manual-purge"):
                        assert db.execute("SELECT count(*) FROM audit_retention_journal WHERE organization=%s AND action=%s",
                                          (org,action)).fetchone()[0] == 1
                    db.execute("UPDATE audit_record SET payload=jsonb_set(payload,'{target}','\"rewritten\"') "
                               "WHERE organization=%s AND sequence=%s", (org, first_sequence + 2))
                cli(verify_retained, custody_env, False)
                print("PASS independent archive, durable evidence on interrupted prune, holds, overlapping runs, confirmed purge, retired event replay and authenticated suffix rewrite detection")
                # A ledger that has grown for months, as the service would have written it.
                size = int(os.environ.get("FP_TEST_AUDIT_RECORDS", "20000"))
                large, previous = "large-" + uuid4().hex, bytes(32)
                with psycopg.connect(migrator) as db:
                    with db.cursor().copy("COPY audit_record (organization,sequence,issuer,event_id,payload,prior_digest,digest,"
                                          "received_at) FROM STDIN") as copy:
                        old = datetime.now(timezone.utc) - timedelta(days=100)
                        for sequence in range(1, size + 1):
                            item = {"id":str(uuid4()), "organizationId":large, "actorId":f"actor-{sequence % 50}",
                                    "action":"test.write", "outcome":"success", "target":f"target-{sequence % 1000}",
                                    "occurredAt":"2026-01-01T00:00:00+00:00", "requestId":f"request-{sequence}"}
                            digest = hashlib.sha256(previous + json.dumps([large, sequence, "fixture", item],
                                                    sort_keys=True, separators=(",", ":")).encode()).digest()
                            copy.write_row((large, sequence, "fixture", item["id"], json.dumps(item), previous, digest, old))
                            previous = digest
                with psycopg.connect(migrator, autocommit=True) as db:
                    db.execute("ANALYZE audit_record")
                def write_large():
                    event = make_event(large)
                    token = make_token(key, {"scope":"audit:write", "organization_id":large, "action":event["action"],
                                             "target":event["target"], "event_id":event["id"]})
                    began = time.monotonic()
                    answer = http(tls, RECORDS, token, event)
                    return answer[0], time.monotonic() - began
                def remaining():
                    with psycopg.connect(migrator) as db:
                        return db.execute("SELECT count(*),min(sequence) FROM audit_record WHERE organization=%s", (large,)).fetchone()
                def timed(name, arguments, environment):
                    began = time.monotonic()
                    output = cli(arguments, environment)
                    durations[name] = round(time.monotonic() - began, 1)
                    return output
                durations, head, evidence = {}, folder / "large-checkpoint", folder / "large.jws"
                assert write_large()[0] == 201
                head.write_text(timed("sign-checkpoint", ["sign-checkpoint", large, private_key], custody_env))
                timed("sign-retention", ["sign-retention", large, "expire", head, public_key, private_key, evidence, "-"], custody_env)
                prune = ["apply-retention", evidence, public_key, destination, "-", "-"]
                # A prune that has not ended holds up neither the members' events nor a hold, and the hold still counts.
                hold = uuid4()
                with psycopg.connect(migrator) as holder, psycopg.connect(migrator, autocommit=True) as watch:
                    holder.execute("SELECT 1 FROM audit_record WHERE organization=%s AND sequence=1 FOR UPDATE", (large,))
                    run = started(prune, expirer)
                    def deleting():
                        assert run.poll() is None, run.communicate()[1]
                        return watch.execute("SELECT count(*) FROM pg_locks WHERE NOT granted "
                                             "AND locktype='transactionid'").fetchone()[0] == 1
                    until(deleting, 60 + size / 1000)
                    during = [write_large() for _ in range(5)]
                    assert [status for status, _ in during] == [201] * 5, during
                    watch.execute("SET lock_timeout='1s'")
                    watch.execute("SELECT audit_establish_hold(%s,%s)", (large, hold))
                    holder.rollback()
                    _, error = run.communicate(timeout=60 + size / 1000)
                    assert run.returncode != 0 and "Active retention hold" in error, error
                    assert remaining() == (size + 6, 1)
                    watch.execute("SELECT audit_release_hold(%s,%s)", (large, hold))
                ended, appended, pruning = Event(), [], []
                def members():
                    with psycopg.connect(migrator, autocommit=True) as watch:
                        while not ended.is_set():
                            appended.append(write_large())
                            if watch.execute("SELECT count(*) FROM pg_locks WHERE granted AND locktype='advisory'").fetchone()[0]:
                                pruning.append(time.monotonic())
                            time.sleep(.05)
                with ThreadPoolExecutor(max_workers=1) as pool:
                    writing = pool.submit(members)
                    try:
                        timed("apply-retention", prune, expirer)
                    finally:
                        ended.set()
                    writing.result()
                assert appended and all(status == 201 for status, _ in appended), appended
                assert remaining() == (6 + len(appended), size + 1)
                durations["of it the transaction"] = round(pruning[-1] - pruning[0], 1) if pruning else 0
                timed("verify-retained", ["verify-retained", evidence, public_key], custody_env)
                print(f"PASS a prune of {size} records, in seconds {durations}, beside {len(appended)} new events of the same "
                      f"organization, the slowest {max(took for _, took in appended) * 1000:.0f} ms; a hold set during a prune stops it")
            # Audit answers 503 when the ledger or the machine is too slow. A writer then sends the same event again.
            refused = []
            def patient(request):
                for _ in range(5):
                    answer = request()
                    if answer[0] != 503:
                        break
                    refused.append(answer)
                    time.sleep(.2)
                return answer
            def rows():
                with psycopg.connect(migrator) as db:
                    return db.execute("SELECT count(*) FROM audit_record WHERE organization=%s", (org,)).fetchone()[0]
            before = rows()
            with psycopg.connect(migrator) as holder:
                holder.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s,0))", (org,))
                delayed = make_event(org)
                answer = write(delayed)
                assert (answer[0], answer[1]["code"]) == (503, "AUDIT_UNAVAILABLE"), answer
            assert patient(lambda: write(delayed))[0] in (200, 201)
            assert rows() == before + 1
            print("PASS an event refused while the ledger was locked is stored once when it is sent again")
            idle_start = snapshot(proc)
            time.sleep(2)
            idle_end = snapshot(proc)
            batches = []
            for _ in range(3):
                starting, stored = snapshot(proc), rows()
                refused.clear()
                wall = time.monotonic()
                def operation(index):
                    start = time.monotonic()
                    if index % 5 == 0:
                        answer = patient(lambda: query(limit=5))
                        assert answer[0] == 200, answer
                    else:
                        event = make_event(org)
                        answer = patient(lambda: write(event))
                        assert answer[0] in (200, 201), answer
                    return round((time.monotonic()-start)*1000,3)
                with ThreadPoolExecutor(max_workers=8) as pool:
                    readings = list(pool.map(operation, range(100)))
                elapsed = time.monotonic()-wall
                ended = snapshot(proc)
                assert rows() == stored + 80, "each event is stored once"
                batches.append({"latency_ms":readings,"refused":len(refused),"elapsed_s":elapsed,
                                "cpu_s":ended["cpu_seconds"]-starting["cpu_seconds"],
                                "rss_KiB":ended["VmRSS_KiB"],"peak_KiB":ended["VmHWM_KiB"]})
            with psycopg.connect(migrator) as db:
                size, count = db.execute("SELECT pg_total_relation_size('audit_record'), count(*) FROM audit_record").fetchone()
                connection_count = db.execute("SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND usename=%s", (RUNTIME,)).fetchone()[0]
            Path("/results/measurements.json").write_text(json.dumps({
                "first_process_ready_ms":first, "restart_ready_ms":warm, "idle_2s_start":idle_start, "idle_2s_end":idle_end,
                "trials_8_clients_100_requests":batches, "ledger_bytes":size, "ledger_rows":count,
                "runtime_database_connections":connection_count}, indent=2)+"\n")
        finally:
            if proc.poll() is None:
                stop()


if __name__ == "__main__":
    main()
