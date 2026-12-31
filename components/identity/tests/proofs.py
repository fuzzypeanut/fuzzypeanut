"""One-time proofs (PRD 0061): used once, also after a crash of the database, and their rows go after they expired.
And the checks behind open pages, which wait for a place, never keep others from signing in, signing out or suspending.

run.sh kills PostgreSQL and starts it again when this prints CRASH, and lets every commit wait that must last from HOLD
to RELEASE.
"""
from base64 import urlsafe_b64encode
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
from http.client import HTTPSConnection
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
from cryptography.hazmat.primitives.serialization import Encoding, NoEncryption, PrivateFormat, PublicFormat
import psycopg

EXECUTABLE = "/app/fp-identity"
TLS = ssl.create_default_context(cafile="/fixture/ca.crt")


def encode(value):
    return urlsafe_b64encode(value).rstrip(b"=")


def database(role, fixture):
    password = Path("/fixture", fixture).read_text().strip()
    return f"postgresql://fp_identity_{role}:{password}@postgres/fp_identity?sslmode=verify-full&sslrootcert=/fixture/ca.crt"


MIGRATION, RUNTIME = database("migration", "first-migration"), database("runtime", "first-runtime")


def sql(statement, *values, role=MIGRATION):
    with psycopg.connect(role, autocommit=True) as db:
        result = db.execute(statement, values or None)
        return result.fetchall() if result.description else None


def count():
    return sql("SELECT count(*) FROM consumed_proof")[0][0]


def fill(rows, age):
    sql("INSERT INTO consumed_proof SELECT 'fixture',gen_random_uuid()::text,now()-%s::interval FROM generate_series(1,%s)",
        age, rows)


def main():
    suffix = uuid4().hex
    provider, issuer = "proofs-" + suffix, "urn:fp:fixture:" + suffix
    workload = "fp.workload." + sha256(suffix.encode()).hexdigest()
    adapter, inviter, controller, edge, administration = (name + "-" + suffix for name in (
        "adapter", "inviter", "controller", "edge", "administration"))
    names = {adapter: "identity:establish", workload: "identity:workload-readiness",
             inviter: "identity:accept-federated-invitation", controller: "identity:workload-admission",
             edge: "identity:inspect identity:revoke identity:device-access", administration: "identity:administer-accounts"}
    with tempfile.TemporaryDirectory() as work:
        folder = Path(work)
        (folder / "migration").write_text(MIGRATION)
        (folder / "runtime").write_text(RUNTIME)
        admin = dict(os.environ, FP_DATABASE_URL_FILE=str(folder / "migration"))

        def tool(*args):
            return subprocess.run([EXECUTABLE, *args], env=admin, check=True, capture_output=True, text=True).stdout.strip()

        tool("migrate")
        keys, trust = {name: Ed25519PrivateKey.generate() for name in names}, {}
        for name, scope in names.items():
            path = folder / (sha256(name.encode()).hexdigest() + ".pem")
            path.write_bytes(keys[name].public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo))
            trust[name] = {"public_key_file": str(path), "scopes": scope.split()}
            tool("workload-key", "admit", "fixture", name, str(path))
        (folder / "trust").write_text(json.dumps(trust))
        delegation = folder / "delegation"
        delegation.write_bytes(Ed25519PrivateKey.generate().private_bytes(Encoding.PEM, PrivateFormat.PKCS8, NoEncryption()))
        actor = tool("operator", "fixture", "create-user", "Fixture User")
        tool("operator", "fixture", "add-provider", provider, issuer, adapter)
        tool("operator", "fixture", "link", provider, "subject", actor)
        tool("operator", "fixture", "enable-provider", provider)

        def start(port):
            service = subprocess.Popen([EXECUTABLE], env=dict(os.environ, FP_DATABASE_URL_FILE=str(folder / "runtime"),
                FP_WORKLOAD_TRUST_FILE=str(folder / "trust"), FP_IDENTITY_LISTEN=f"127.0.0.1:{port}",
                FP_DELEGATION_ISSUER="identity-delegate", FP_DELEGATION_KEY_FILE=str(delegation)))
            for _ in range(100):
                assert service.poll() is None
                try:
                    with urlopen(f"https://localhost:{port}/health/ready", context=TLS, timeout=5):
                        return service
                except URLError:
                    time.sleep(.05)
            raise AssertionError("readiness timeout")

        def proof(name, lifetime, **fields):
            now = int(time.time())
            claims = {"iss": name, "aud": "fp.identity", "scope": names[name], "iat": now, "nbf": now,
                      "exp": now + lifetime, "jti": str(uuid4()), **fields}
            data = encode(b'{"alg":"EdDSA","typ":"JWT"}') + b"." + encode(json.dumps(claims).encode())
            return (data + b"." + encode(keys[name].sign(data))).decode(), claims["jti"]

        def post(*args, **options):
            return call(*args, **options)[0]

        def call(path, token, body=None, port=8443):
            request = Request(f"https://localhost:{port}/internal/v1/{path}", method="POST",
                data=json.dumps(body or {}).encode(), headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"})
            try:
                with urlopen(request, context=TLS, timeout=10) as response:
                    return response.status, json.loads(response.read() or b"null")
            except HTTPError as response:
                return response.status, None

        def stored(jti):
            return sql("SELECT count(*) FROM consumed_proof WHERE jti=%s", jti)[0][0]

        def others(port):
            """Whether the other two callers' new proofs were stored: an invitation and the change of a workload key."""
            invitation, first = proof(inviter, 5, sub="someone", provider_id=provider, upstream_issuer=issuer,
                                      invitation_digest="ab" * 32)
            change = {"action": "withdraw", "issuer": "fp.workload." + "a" * 64}
            key, second = proof(controller, 5, sub=controller,
                                workload_key_digest=sha256(json.dumps(change).encode()).hexdigest())
            post("identity/invitations/accept-federated", invitation, port=port)
            answer = post("workload-keys", key, change, port=port)
            return stored(first), stored(second), answer == 409

        def sign_in():
            return proof(adapter, 55, sub="subject", provider_id=provider, upstream_issuer=issuer)

        # The migration on a table that grew for a long time, while a request still holds it for longer than the
        # service itself would wait.
        sql("DROP FUNCTION delete_expired_proofs()")
        sql("DELETE FROM _sqlx_migrations WHERE version=28")
        sql("TRUNCATE consumed_proof")
        fill(300_000, "1 day")
        fill(3, "30 seconds")
        fill(4, "-50 seconds")
        before = sql("SELECT pg_total_relation_size('consumed_proof')")[0][0]
        held = threading.Event()

        def hold():
            with psycopg.connect(MIGRATION) as db:
                db.execute("LOCK TABLE consumed_proof IN ROW EXCLUSIVE MODE")
                held.set()
                time.sleep(3)

        holder = threading.Thread(target=hold)
        holder.start()
        assert held.wait(5)
        began = time.monotonic()
        tool("migrate")
        holder.join()
        after = sql("SELECT pg_total_relation_size('consumed_proof')")[0][0]
        assert (count(), after < 200_000 < before) == (7, True), (count(), before, after)
        print(f"PASS the migration waited for an open request, kept every proof that is not expired for a minute and "
              f"shrank the table from {before} to {after} bytes in {time.monotonic() - began:.1f} s, 3 s of them waiting")

        # The service's role can delete expired rows only, and only through the function.
        assert sql("SELECT has_function_privilege('public','delete_expired_proofs()','EXECUTE'), prosecdef, "
                   "pg_get_userbyid(proowner) FROM pg_proc WHERE proname='delete_expired_proofs'") \
            == [(False, True, "fp_identity_migration")]
        for statement in ("DELETE FROM consumed_proof", "TRUNCATE consumed_proof", "SELECT * FROM consumed_proof"):
            try:
                sql(statement, role=RUNTIME)
            except psycopg.errors.InsufficientPrivilege:
                continue
            raise AssertionError(statement)
        sql("TRUNCATE consumed_proof")
        fill(3, "30 seconds")
        fill(4, "-50 seconds")
        fill(12, "2 minutes")
        with psycopg.connect(MIGRATION) as other:
            other.execute("SELECT pg_advisory_xact_lock(hashtextextended('fp_identity.delete_expired_proofs',0))")
            assert sql("SELECT delete_expired_proofs()", role=RUNTIME) == [(0,)]
        assert sql("SELECT delete_expired_proofs()", role=RUNTIME) == [(12,)] and count() == 7
        print("PASS the runtime role deletes only proofs that expired more than a minute ago, one replica at a time")

        # More than 5000 rows a minute, again and again.
        sql("TRUNCATE consumed_proof")
        fill(7, "-1 hour")
        sizes = []
        for _ in range(6):
            fill(20_000, "2 minutes")
            service = start(8443)
            try:
                deadline = time.monotonic() + 20
                while count() > 7 and time.monotonic() < deadline:
                    time.sleep(.2)
                assert count() == 7
            finally:
                service.terminate()
                service.wait()
            sql("VACUUM consumed_proof")
            sizes.append(sql("SELECT pg_total_relation_size('consumed_proof')")[0][0])
        # PostgreSQL uses the emptied pages of an index again one round later, so the first round is smaller.
        assert max(sizes[2:]) <= sizes[1] * 1.1, sizes
        print(f"PASS the service deleted 20000 expired proofs in one run, six times, and the table stopped growing: {sizes}")

        # The empty end of the table. Requests insert meanwhile and wait as long for a lock as the service does. PostgreSQL
        # gives the pages back only under a lock that no request passes. Here it holds that lock for a moment. It can hold
        # it for seconds when the file system is slow, so this looks at whether it gives pages back at all.
        def vacuum_empty_end():
            sql("TRUNCATE consumed_proof")
            fill(20_000, "2 minutes")
            # New rows go to the front, as in a table that is in use for a while.
            sql("DELETE FROM consumed_proof WHERE ctid < '(100,0)'")
            sql("VACUUM (TRUNCATE false) consumed_proof")
            stop, failed, inserted = threading.Event(), [], []

            def insert():
                with psycopg.connect(RUNTIME, autocommit=True, options="-c lock_timeout=1500 -c statement_timeout=2500") as db:
                    while not stop.wait(.01):
                        try:
                            db.execute("INSERT INTO consumed_proof SELECT 'live',gen_random_uuid()::text,now()+interval '1 hour'")
                            inserted.append(1)
                        except psycopg.Error as error:
                            failed.append(error)

            requests = [threading.Thread(target=insert) for _ in range(4)]
            for request in requests:
                request.start()
            try:
                while sql("SELECT delete_expired_proofs()", role=RUNTIME)[0][0]:
                    pass
                full = sql("SELECT pg_relation_size('consumed_proof')")[0][0]
                sql("VACUUM consumed_proof")
                time.sleep(.2)
            finally:
                stop.set()
                for request in requests:
                    request.join()
            assert len(inserted) > 20 and not failed, (len(inserted), failed)
            return full, sql("SELECT pg_relation_size('consumed_proof')")[0][0]

        def kept_tables():
            return [name for name, in sql("SELECT relname::text FROM pg_class WHERE 'vacuum_truncate=false'=ANY(reloptions) ORDER BY 1")]

        # The migration for proofs that ran again above did not take the setting away.
        assert kept_tables() == ["consumed_proof", "platform_session"], kept_tables()
        sql("ALTER TABLE consumed_proof SET (autovacuum_enabled=false)")
        sql("ALTER TABLE consumed_proof RESET (vacuum_truncate)")
        sql("ALTER TABLE platform_session RESET (vacuum_truncate)")
        sql("DELETE FROM _sqlx_migrations WHERE version=29")
        full, before = vacuum_empty_end()
        assert before < full / 2, (full, before)
        tool("migrate")
        assert kept_tables() == ["consumed_proof", "platform_session"], kept_tables()
        full, after = vacuum_empty_end()
        assert after >= full, (full, after)
        sql("ALTER TABLE consumed_proof RESET (autovacuum_enabled)")
        sql("TRUNCATE consumed_proof")
        print(f"PASS VACUUM leaves the empty end of the table alone while requests insert: {after} of {full} bytes stayed, "
              f"{before} without the migration")

        service = start(8443)
        try:
            # A used proof stays used after the database lost its memory.
            used, _ = sign_in()
            challenge = str(uuid4())
            ready, _ = proof(workload, 5, sub=workload, jti=challenge)
            assert post("identity/sessions", used) == 201
            assert post("identity/workloads/readiness-proof", ready, {"workload": workload, "challenge": challenge}) == 200
            assert post("identity/workloads/readiness-proof", ready, {"workload": workload, "challenge": challenge}) == 409
            started = sql("SELECT pg_postmaster_start_time()")
            print("CRASH", flush=True)
            for _ in range(120):
                try:
                    if sql("SELECT pg_postmaster_start_time()") != started:
                        break
                except psycopg.OperationalError:
                    pass
                time.sleep(.25)
            else:
                raise AssertionError("PostgreSQL was not started again")
            answers = []
            for _ in range(40):
                answers.append(post("identity/sessions", used))
                if answers[-1] != 503:
                    break
                time.sleep(.25)
            assert answers[-1] == 409, answers
            print("PASS a used sign-in proof is refused after PostgreSQL was killed")

            # While the disk is slow, a check of a connected device answers unless it has something to record, and so does
            # one of a workload. A sign-in waits.
            device, password = str(uuid4()), encode(os.urandom(32)).decode()
            sql("INSERT INTO device_credential (id,secret_digest,account,account_generation,provider,provider_revision,issuer,"
                "subject,organization,protocol,books,name) SELECT %s,%s,u.id,u.session_generation,p.id,p.revision,%s,'subject',"
                "'household','webdav','{files}','Fixture' FROM canonical_user u, provider p WHERE u.id=%s AND p.id=%s",
                device, sha256(password.encode()).digest(), issuer, actor, provider)
            first = {"id": device, "password": password, "protocol": "webdav"}
            use = {**first, "route": {"owner": "fp.files", "action": "fp.files.read", "id": "dav"}}

            def access(body):
                began = time.monotonic()
                return post("identity/devices/access", proof(edge, 30, sub=edge)[0], body), time.monotonic() - began

            def held(wanted):
                for _ in range(120):
                    if (sql("SHOW synchronous_standby_names")[0][0] != "") == wanted:
                        return
                    time.sleep(.25)
                raise AssertionError("run.sh did not change PostgreSQL's setting")

            def readiness(_):
                began, challenge = time.monotonic(), str(uuid4())
                token = proof(workload, 5, sub=workload, jti=challenge)[0]
                body = {"workload": workload, "challenge": challenge}
                first = post("identity/workloads/readiness-proof", token, body)
                took = time.monotonic() - began
                assert post("identity/workloads/readiness-proof", token, body) == 409
                return first, took

            def establish(_):
                began = time.monotonic()
                return post("identity/sessions", sign_in()[0]), time.monotonic() - began

            print("HOLD", flush=True)
            held(True)
            with ThreadPoolExecutor(max_workers=5) as pool:
                asked = {"first": pool.submit(access, first), "again": pool.submit(access, {**use, "recheck": True}),
                         "use": pool.submit(access, use), "workload": pool.submit(readiness, None),
                         "sign-in": pool.submit(establish, None)}
                time.sleep(3)
                print("RELEASE", flush=True)
                held(False)
                answers = {name: answer.result() for name, answer in asked.items()}
            assert [status for status, _ in answers.values()] == [200, 200, 200, 200, 201], answers
            quick = [answers[name][1] for name in ("first", "again", "workload")]
            assert max(quick) < 1 and answers["use"][1] > 2 and answers["sign-in"][1] > 2, answers
            assert sql("SELECT action FROM device_credential_event WHERE credential=%s", device) == [("use",)]
            print(f"PASS while commits waited, device checks without a record and a workload's readiness took at most "
                  f"{max(quick) * 1000:.0f} ms, and a new use and a sign-in waited {answers['use'][1]:.1f} s")

            # 160 open connections ask without a pause, 96 for a session and 64 again for the open transfer of a device
            # that no longer exists. Every look at a key takes 20 ms more.
            sql("CREATE FUNCTION public.pg_is_in_recovery() RETURNS boolean LANGUAGE sql VOLATILE AS "
                "$$SELECT pg_catalog.pg_is_in_recovery() FROM pg_catalog.pg_sleep(0.02)$$")
            sql("ALTER ROLE fp_identity_runtime IN DATABASE fp_identity SET search_path=public,pg_catalog", role=RUNTIME)
            try:
                busy = start(8448)
                try:
                    tool("operator", "fixture", "admit-account-administrator", actor)
                    status, administrator = call("identity/sessions", sign_in()[0], port=8448)
                    assert status == 201
                    lookup, _ = proof(edge, 55, sub=edge)
                    until = time.monotonic() + 12

                    session = "sessions/lookup", {"handle": administrator["handle"]}, {}
                    device = "devices/access", {"id": str(uuid4()), "password": administrator["handle"], "protocol": "webdav",
                        "route": {"owner": "fp.files", "action": "fp.files.read", "id": "dav"}, "recheck": True}, {"x-fp-recheck": "1"}

                    def page(number):
                        path, body, headers = device if number < 64 else session
                        answers, slowest = [], 0
                        peer = HTTPSConnection("localhost", 8448, context=TLS, timeout=10)
                        while time.monotonic() < until:
                            asked = time.monotonic()
                            peer.request("POST", f"/internal/v1/identity/{path}", body=json.dumps(body),
                                headers={"Authorization": f"Bearer {lookup}", "Content-Type": "application/json", **headers})
                            response = peer.getresponse()
                            response.read()
                            answers.append(response.status)
                            slowest = max(slowest, time.monotonic() - asked)
                        peer.close()
                        return answers, slowest

                    with ThreadPoolExecutor(max_workers=160) as pool:
                        pages = [pool.submit(page, number) for number in range(160)]
                        time.sleep(3)
                        requests = []
                        while time.monotonic() < until - 2:
                            status, session = call("identity/sessions", sign_in()[0], port=8448)
                            requests.append(("sign-in", status, 201))
                            if session:
                                requests.append(("sign-out", post("identity/sessions/revoke", proof(edge, 30, sub=edge)[0],
                                               {"handle": session["handle"]}, port=8448), 204))
                            target = tool("operator", "fixture", "create-user", "Another User")
                            revision = sql("SELECT session_generation*2+1 FROM canonical_user WHERE id=%s", target)[0][0]
                            change = {"handle": administrator["handle"], "accountId": target, "change": {
                                "enabled": False, "revision": revision, "requestId": str(uuid4())}}
                            digest = encode(sha256(json.dumps(change).encode()).digest()).decode()
                            requests.append(("suspension", post("identity/accounts/administration", proof(administration, 5,
                                           sub=administration, account_command_digest=digest)[0], change, port=8448), 200))
                        pages = [page.result() for page in pages]
                    answers = [status for page, _ in pages for status in page]
                    slowest = max(slow for _, slow in pages)
                    assert len(requests) >= 9 and all(status == wanted for _, status, wanted in requests), requests
                    assert {status for page, _ in pages[:64] for status in page} == {401}
                    assert {status for page, _ in pages[64:] for status in page} == {200}
                    # The checks did wait, or this proves nothing.
                    assert slowest > .2, slowest
                    print(f"PASS {len(requests)} sign-ins, sign-outs and suspensions succeeded while {len(answers)} checks "
                          f"of 160 connections took up to {slowest:.2f} s")
                finally:
                    busy.terminate()
                    busy.wait()
            finally:
                sql("ALTER ROLE fp_identity_runtime IN DATABASE fp_identity RESET search_path", role=RUNTIME)
                sql("DROP FUNCTION public.pg_is_in_recovery()")

            # A replica whose clock is two minutes behind the database's gets a used proof after its row was deleted.
            # The database's clock is moved forward for new connections of the service instead.
            replayed, jti = sign_in()
            control, control_jti = sign_in()
            assert (post("identity/sessions", replayed), post("identity/sessions", control)) == (201, 201)
            sql("UPDATE consumed_proof SET expires_at=expires_at-interval '3 minutes' WHERE jti IN (%s,%s)", jti, control_jti)
            assert sql("SELECT delete_expired_proofs()", role=RUNTIME)[0][0] >= 2
            sql("CREATE FUNCTION public.clock_timestamp() RETURNS timestamptz LANGUAGE sql VOLATILE AS "
                "$$SELECT pg_catalog.clock_timestamp()+interval '2 minutes'$$")
            sql("ALTER ROLE fp_identity_runtime IN DATABASE fp_identity SET search_path=public,pg_catalog", role=RUNTIME)
            try:
                behind = start(8447)
                try:
                    sessions = sql("SELECT count(*) FROM platform_session")
                    assert post("identity/sessions", replayed, port=8447) == 409
                    assert sql("SELECT count(*) FROM platform_session") == sessions
                    assert others(8447) == (0, 0, True)
                finally:
                    behind.terminate()
                    behind.wait()
            finally:
                sql("ALTER ROLE fp_identity_runtime IN DATABASE fp_identity RESET search_path", role=RUNTIME)
                sql("DROP FUNCTION public.clock_timestamp()")
            # Without the difference of the clocks the deleted row was all that refused it: the test can fail.
            assert post("identity/sessions", control) == 201
            assert others(8443) == (1, 1, False)
            print("PASS a replica whose clock is two minutes behind refuses a used proof whose row is gone")
        finally:
            service.terminate()
            service.wait()


if __name__ == "__main__":
    main()
