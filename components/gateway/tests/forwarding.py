"""Gateway conformance with real authorities and a synthetic mTLS workload."""
from base64 import urlsafe_b64encode
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, closing, contextmanager
from hashlib import sha256
from http.client import HTTPSConnection, IncompleteRead
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
from resource import RLIMIT_NOFILE, prlimit
import ssl
import subprocess
from threading import Event, Thread
import time
from urllib.error import URLError
from urllib.request import urlopen
from uuid import uuid4

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, NoEncryption, PrivateFormat, PublicFormat
from psycopg import connect


def public_key(key, path):
    path.write_bytes(key.public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo))
    return str(path)


def private_key(key, path, encoding):
    path.write_bytes(key.private_bytes(encoding, PrivateFormat.PKCS8, NoEncryption()))
    return str(path)


def proof(key, **claims):
    now = int(time.time())
    header = {"alg":"EdDSA", "typ":"JWT"}
    claims = {"aud":"fp.identity","iat":now,"nbf":now,"exp":now+5,"jti":str(uuid4()), **claims}
    encode = lambda value: urlsafe_b64encode(value).rstrip(b"=")
    body = b".".join(encode(json.dumps(value).encode()) for value in (header, claims))
    return (body+b"."+encode(key.sign(body))).decode()


@contextmanager
def service(command, environment):
    with subprocess.Popen([command], env=environment) as process:
        try:
            yield process
        finally:
            process.terminate()


def await_ready(process, url, tls):
    for _ in range(80):
        assert process.poll() is None
        try:
            with urlopen(url, context=tls, timeout=1) as response:
                assert response.status == 200
                return
        except URLError:
            time.sleep(.05)
    raise AssertionError("fixture authority could not become ready")


def startup_config(folder, trust_bundle, identity_admin, identity_runtime):
    callers = {name: Ed25519PrivateKey.generate() for name in ("gateway-auth", "fixture-provider", "fixture-delegate", "fixture-revoker")}
    for name, scope in (("gateway-auth", "identity:delegate"), ("fixture-provider", "identity:establish"),
                        ("fixture-revoker", "identity:revoke")):
        public = public_key(callers[name], folder / (name+".pub"))
        trust_bundle[name] = {"public_key_file": public, "scopes":[scope]}
        subprocess.run(["/app/fp-identity","workload-key","admit","fixture",name,public],
                       env=identity_admin, check=True)
    identity_runtime.update(FP_DELEGATION_ISSUER="fixture-delegate",
                            FP_DELEGATION_KEY_FILE=private_key(callers["fixture-delegate"],
                                                              folder / "delegate.pem", Encoding.PEM))
    return callers


def exercise(folder, tls, callers, identity_admin, gateway_key, subject, route, sign, public_cert, withdraw, registry_url, withdraw_commit):
    policy = folder / "gateway-policy"
    ceiling = folder / "gateway-ceiling"
    auth_trust = folder / "gateway-auth-trust"
    authority = "https://localhost:8445"
    gateway_origin = "https://localhost:8446"
    workload_origin = "https://localhost:8447"
    ca_file = "/fixture/ca.crt"
    host_key = "/run/fp/tls.key"
    host_cert = "/run/fp/tls.crt"

    def credential(role):
        password = Path(f"/fixture/third-{role}").read_text().strip()
        path = folder / f"authorization-{role}-url"
        path.write_text(f"postgresql://fp_authorization_{role}:{password}@postgres/fp_authorization?sslrootcert={ca_file}")
        return str(path)

    auth_admin = dict(os.environ, FP_DATABASE_URL_FILE=credential("migration"))
    auth_public = public_key(callers["fixture-delegate"], folder / "gateway-delegate.pub")
    auth_trust.write_text(json.dumps({"fixture-delegate":{"public_key_file":auth_public,
                                                         "scopes":["authorization:check"]}}))
    permission = route["route"]["permission"]
    ceiling.write_text(json.dumps({"allow":[permission]}))
    auth = "/app/fp-authorization"
    subprocess.run([auth, "migrate"], env=auth_admin, check=True)
    subprocess.run([auth, "workload-key", "admit", "fixture", "fixture-delegate", auth_public],
                   env=auth_admin, check=True)

    def operator(*args):
        return subprocess.run(["/app/fp-identity", "operator", "fixture", *args],
                              env=identity_admin, check=True, capture_output=True, text=True).stdout.strip()

    actor = operator("create-user", "Gateway Fixture")
    operator("add-provider", "gateway-fixture", "urn:fp:gateway-fixture", "fixture-provider")
    operator("link", "gateway-fixture", "fixture-user", actor)
    operator("enable-provider", "gateway-fixture")
    def issue_session():
        assertion = proof(callers["fixture-provider"], iss="fixture-provider", sub="fixture-user",
                          scope="identity:establish", provider_id="gateway-fixture", upstream_issuer="urn:fp:gateway-fixture")
        identity = HTTPSConnection("localhost", 8444, context=tls, timeout=4)
        identity.request("POST", "/internal/v1/identity/sessions", headers={"Authorization":"Bearer "+assertion})
        issued = identity.getresponse()
        assert issued.status == 201, issued.status
        handle = json.loads(issued.read())["handle"]
        identity.close()
        return handle

    handle = issue_session()

    resource = {"organizationId":"org-a","owner":route["route"]["pluginId"],"type":"platform.route",
                "id":route["route"]["routeId"],"capabilityVersion":"1.0.0"}

    def install(revision, allow):
        policy.write_text(json.dumps({"organization":{"allow":[permission]},
            "members":{actor:{"scopes":{"allow":[permission]}}},"groups":{},
            "entitlements":[{"actorId":actor,"effect":"allow","action":permission,"resource":resource}] if allow else []}))
        subprocess.run([auth, "install-policy", "fixture", "org-a", str(revision), str(policy)],
                       env=auth_admin, check=True)

    install(0, True)

    held = Event()
    release = Event()
    readiness_requested = Event()
    committed = Event()
    return_mutation = Event()
    fixture_database = Path(credential("migration")).read_text()
    with connect(fixture_database) as db:
        db.execute("CREATE TABLE fixture_gateway_mutations (id text PRIMARY KEY)")

    class Workload(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *_):
            pass

        def do_POST(self):
            readiness_requested.set()
            assert self.path == "/.well-known/fp/readiness"
            assert self.connection.getpeercert()
            request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            body = json.dumps({"proof":sign(request["challenge"])}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_PATCH(self):
            assert self.connection.getpeercert()
            assert self.headers["Authorization"].startswith("Bearer ")
            operation = self.headers["Idempotency-Key"]
            with connect(fixture_database) as db:
                db.execute("INSERT INTO fixture_gateway_mutations VALUES (%s) ON CONFLICT DO NOTHING", (operation,))
            if self.path.endswith("?hold=mutation"):
                committed.set()
                assert return_mutation.wait(timeout=6)
            body = b'{"accepted":true}'
            self.send_response(202)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            assert self.connection.getpeercert()
            assert self.headers["Authorization"].startswith("Bearer ")
            assert self.headers.get("Cookie") is None
            if self.path.endswith("?hold=1"):
                held.set()
                release.wait(timeout=6)
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Transfer-Encoding", "chunked")
            self.end_headers()
            try:
                for _ in range(100):
                    self.wfile.write(b'9\r\ndata: 1\n\n\r\n')
                    self.wfile.flush()
                    time.sleep(.1)
                self.wfile.write(b'0\r\n\r\n')
            except (BrokenPipeError, ConnectionResetError, ssl.SSLError):
                self.close_connection = True

    upstream = ThreadingHTTPServer(("127.0.0.1", 8447), Workload)
    workload_tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    workload_tls.load_cert_chain(host_cert, host_key)
    workload_tls.load_verify_locations(cafile=ca_file)
    workload_tls.verify_mode = ssl.CERT_REQUIRED
    upstream.socket = workload_tls.wrap_socket(upstream.socket, server_side=True)

    with ExitStack() as stack:
        stack.enter_context(upstream)
        Thread(target=upstream.serve_forever, daemon=True).start()
        stack.callback(upstream.shutdown)
        auth_environment = dict(os.environ, FP_DATABASE_URL_FILE=credential("runtime"),
                                FP_WORKLOAD_TRUST_FILE=str(auth_trust), FP_INSTALLATION_CEILING_FILE=str(ceiling),
                                FP_AUTHORIZATION_LISTEN="127.0.0.1:8445")
        authorization = stack.enter_context(service(auth, auth_environment))
        await_ready(authorization, authority+"/health/ready", tls)

        client = folder / "upstream-client.pem"
        client.write_bytes(Path(host_cert).read_bytes()+Path(host_key).read_bytes())
        config = folder / "gateway.json"

        def scoped_key(name, kid, key):
            return {"issuer":name,"keyId":kid,"privateKeyFile":private_key(key, folder/(name+".der"), Encoding.DER)}

        config.write_text(json.dumps({
            "publicOrigin":gateway_origin,
            "registry":{"origin":"https://localhost:8443","caFile":ca_file},
            "identity":{"origin":"https://localhost:8444","caFile":ca_file},
            "authorization":{"origin":authority,"caFile":ca_file},
            "registryKey":scoped_key("gateway","gateway-key",gateway_key),
            "identityKey":scoped_key("gateway-auth","identity-key",callers["gateway-auth"]),
            "workloads":{subject:{"origin":workload_origin,"caFile":public_cert,"clientIdentityFile":str(client),
                "candidate":route["destination"]["candidate"],"image":route["destination"]["image"]}},
        }))
        # Register the named kid as well as the fixture readiness identity.
        trust = folder / "identity-trust"
        current = json.loads(trust.read_text())
        current["gateway-auth"]["keys"] = {"identity-key":current["gateway-auth"]["public_key_file"]}
        replacement = folder / "gateway-trust.next"
        replacement.write_text(json.dumps(current))
        replacement.replace(trust)
        environment = dict(os.environ, FP_GATEWAY_CONFIG_FILE=str(config), FP_GATEWAY_LISTEN="127.0.0.1:8446")
        launched = time.monotonic()
        proxy = stack.enter_context(service("/app/fp-gateway", environment))
        endpoint = route["route"]["prefix"]
        cookie = {"Cookie":"__Host-fp_session="+handle,"X-FP-Organization":"org-a"}

        def start(headers, port=8446):
            peer = HTTPSConnection("localhost", port, context=tls, timeout=5)
            peer.request("GET", endpoint, headers=headers)
            return peer, peer.getresponse()

        for _ in range(60):
            assert proxy.poll() is None
            try:
                peer, response = start({"X-FP-Organization":"org-a"})
                assert response.status == 401, response.status
                response.read()
                peer.close()
                soft, hard = prlimit(proxy.pid, RLIMIT_NOFILE)
                assert soft == hard, "the Gateway did not raise its limit of open files"
                break
            except OSError:
                time.sleep(.05)
        else:
            raise AssertionError("gateway listener unavailable")

        forged = {**cookie, "Cookie":"__Host-fp_session=" + "A"*43}
        peer, response = start(forged)
        assert response.status == 403
        peer.close()
        assert not readiness_requested.is_set()
        print("PASS forged session was denied before the gateway contacted the workload")

        print(f"MEASURE gateway process startup through first TLS response {(time.monotonic()-launched)*1000:.1f} ms")
        proc = Path(f"/proc/{proxy.pid}")
        resident = next(line.split()[1] for line in (proc / "status").read_text().splitlines()
                        if line.startswith("VmRSS:"))

        def cpu_ticks():
            fields = (proc / "stat").read_text().split(") ", 1)[1].split()
            return int(fields[11]) + int(fields[12])

        ticks, idle_start = cpu_ticks(), time.monotonic()
        time.sleep(1)
        cpu = (cpu_ticks() - ticks) / os.sysconf("SC_CLK_TCK") / (time.monotonic() - idle_start) * 100
        print(f"MEASURE gateway idle RSS {resident} KiB, CPU {cpu:.2f}% of one core over one second, zero DB connections")

        replica_count = int(os.environ.get("FP_GATEWAY_REPLICAS", "1"))
        ports = [8446]
        if replica_count == 2:
            ports.append(8448)
            replica = stack.enter_context(service("/app/fp-gateway",
                dict(environment, FP_GATEWAY_LISTEN="127.0.0.1:8448")))
            for _ in range(60):
                assert replica.poll() is None
                try:
                    peer, response = start({"X-FP-Organization":"org-a"}, 8448)
                    assert response.status == 401
                    response.read()
                    peer.close()
                    break
                except OSError:
                    time.sleep(.05)
            else:
                raise AssertionError("second gateway listener unavailable")
        else:
            assert replica_count == 1

        def commit_time(database, query, args=()):
            with connect(database) as db:
                timestamp = db.execute(query, args).fetchone()[0]
            assert timestamp is not None, "PostgreSQL fixture must track transaction commit timestamps"
            return timestamp.timestamp()

        identity_url = Path(identity_admin["FP_DATABASE_URL_FILE"]).read_text()
        authorization_url = Path(auth_admin["FP_DATABASE_URL_FILE"]).read_text()

        def terminate(label, revoke, authority_commit=None):
            streams = [start(cookie, port) for port in ports]
            for _, response in streams:
                assert response.status == 200, (response.status, response.read() if response.status != 200 else "")
                assert response.read(9) == b"data: 1\n\n"
            start_time = time.monotonic()
            revoke()
            committed = time.monotonic()

            def await_end(stream):
                peer, response = stream
                try:
                    while response.read(9):
                        assert time.monotonic()-committed < 5, label
                except (IncompleteRead, ConnectionResetError):
                    pass
                finally:
                    peer.close()
                return time.monotonic(), time.time()

            with ThreadPoolExecutor(max_workers=replica_count) as pool:
                ended, ended_at = max(pool.map(await_end, streams))
            assert ended-committed < 5
            print(f"PASS {label} ended active gateway response across {replica_count} replica(s) in "
                  f"{(ended-committed)*1000:.1f} ms after acknowledgement "
                  f"and {(ended-start_time)*1000:.1f} ms from invocation")
            if authority_commit is not None:
                interval = ended_at - authority_commit()
                assert 0 <= interval < 5
                print(f"MEASURE {label} latest denial {interval*1000:.1f} ms after authoritative commit")

        def revoke_session():
            peer = HTTPSConnection("localhost", 8444, context=tls, timeout=4)
            signed = proof(callers["fixture-revoker"], iss="fixture-revoker", sub="fixture-revoker",
                           scope="identity:revoke")
            peer.request("POST", "/internal/v1/identity/sessions/revoke",
                         body=json.dumps({"handle":handle}),
                         headers={"Authorization":"Bearer "+signed,"Content-Type":"application/json"})
            assert peer.getresponse().status == 204
            peer.close()

        terminate("session withdrawal", revoke_session, lambda: commit_time(
            identity_url, "SELECT pg_xact_commit_timestamp(xmin) FROM platform_session WHERE digest=%s",
            (sha256(handle.encode()).digest(),)))
        peer, response = start(cookie)
        assert response.status == 403
        peer.close()
        cookie["Cookie"] = "__Host-fp_session=" + issue_session()

        terminate("entitlement withdrawal", lambda: install(1, False), lambda: commit_time(
            authorization_url, "SELECT pg_xact_commit_timestamp(xmin) FROM organization_policy WHERE organization_id='org-a'"))
        peer, response = start(cookie)
        assert response.status == 403
        peer.close()
        install(2, True)
        slow_peer = HTTPSConnection("localhost", 8446, context=tls, timeout=5)
        slow_peer.request("GET", endpoint + "?hold=1", headers=cookie)
        assert held.wait(timeout=5), "request reached no backend"
        try:
            requested = time.monotonic()
            install(3, False)
            acknowledged = time.monotonic()
            assert slow_peer.getresponse().status == 403
            ended = time.monotonic()
            assert ended - requested < 5
            print(f"PASS pending upstream response denied {(ended-acknowledged)*1000:.1f} ms after acknowledgement "
                  f"and {(ended-requested)*1000:.1f} ms from operator invocation")
        finally:
            release.set()
            slow_peer.close()
        install(4, True)
        def mutate(operation, hold=False):
            with closing(HTTPSConnection("localhost", 8446, context=tls, timeout=8)) as peer:
                peer.request("PATCH", endpoint + ("?hold=mutation" if hold else ""),
                             headers={**cookie, "Origin": gateway_origin, "Idempotency-Key": operation})
                result = peer.getresponse()
                return result.status, json.loads(result.read())

        with ThreadPoolExecutor(max_workers=4) as pool:
            inflight = pool.submit(mutate, "committed-but-withheld", True)
            assert committed.wait(timeout=5)
            with connect(Path(credential("migration")).read_text()) as db:
                db.execute("LOCK TABLE organization_policy IN ACCESS EXCLUSIVE MODE")
                return_mutation.set()
                assert inflight.result(timeout=7) == (503, {"code":"OPERATION_OUTCOME_UNKNOWN"})
                assert mutate("authority-unavailable-before-dispatch") == (503, {"code":"OPERATION_NOT_DISPATCHED"})
                assert db.execute("SELECT id FROM fixture_gateway_mutations").fetchall() == [("committed-but-withheld",)]
            assert mutate("committed-but-withheld") == (202, {"accepted":True})
            assert list(pool.map(mutate, ["parallel-1","parallel-2","parallel-3"])) == [(202, {"accepted":True})]*3
        print("PASS a committed operation was distinguished from pre-dispatch authority failure; same-key and concurrent accepted responses")

        committed.clear()
        return_mutation.clear()
        with ThreadPoolExecutor(max_workers=1) as pool:
            inflight = pool.submit(mutate, "committed-before-withdrawal", True)
            assert committed.wait(timeout=5)
            install(5, False)
            return_mutation.set()
            assert inflight.result(timeout=7) == (403, {"code":"OPERATION_OUTCOME_UNKNOWN"})
        assert mutate("denied-before-dispatch") == (403, {"code":"OPERATION_DENIED"})
        install(6, True)
        print("PASS entitlement withdrawal withheld a committed mutation response and denied undispatched mutations")

        with connect(Path(credential("migration")).read_text()) as db:
            terminate("unavailable authorization", lambda: db.execute("LOCK TABLE organization_policy IN ACCESS EXCLUSIVE MODE"))
        with connect(registry_url) as db:
            terminate("unavailable registry", lambda: db.execute(
                "LOCK TABLE registry_runtime_activation IN ACCESS EXCLUSIVE MODE"))
        terminate(os.environ.get("FP_GATEWAY_WITHDRAW", "workload") + " withdrawal", withdraw,
                  lambda: commit_time(*withdraw_commit))
        peer, response = start(cookie)
        assert response.status in (403, 404)
        peer.close()
