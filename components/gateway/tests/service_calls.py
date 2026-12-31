"""Calls between applications (PRD 0100) with the real Registry, Identity, Authorization and Gateway.

The applications use the Python SDK, or the Rust SDK if its test program is there (FP_TEST_SERVICES_PEER). Their packages are signed and approved; only their activation is a fixture. The
second capability has operations of every kind, so that the edges can be tried that no platform interface has.
"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from datetime import datetime
from hashlib import sha256
from http.client import HTTPSConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import ssl
import subprocess
from threading import Event, Thread
import time
from uuid import uuid4

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
import psycopg

from forwarding import await_ready, private_key, public_key, service
from services_peer import PROGRAM, RustServices
from fuzzypeanut_sdk.services import Refused, Retry, ServiceError, Services, Unavailable, Unknown, _encode, handling

CA, CERT, KEY = "/fixture/ca.crt", "/run/fp/tls.crt", "/run/fp/tls.key"
MANAGE = "platform.connections.manage"
FULL = 4 * 1024 * 1024
TOOLS, COURIER_TOOLS = "org.fuzzypeanut.desk.tools", "org.fuzzypeanut.courier.tools"


def tools_contract():
    """A capability that is no platform interface, with operations of every kind."""
    def operation(kind=None):
        value = {"responses": {"200": {"description": "Done"}}}
        return {**value, "x-fp-service-call": kind} if kind else value
    return {"openapi": "3.1.0", "info": {"title": "Tools", "version": "1.0.0"}, "paths": {
        "/echo": {"post": operation("call")}, "/chain": {"post": operation("call")}, "/hold": {"post": operation("call")},
        "/lost": {"post": operation("call")}, "/slow": {"get": operation("call")}, "/status/{code}": {"get": operation("call")},
        "/member/{action}": {"post": operation("member")}, "/private": {"get": operation()}}}


class Application:
    """A workload with its own key, the SDK, and a server that only the Gateway's certificate can reach."""

    def __init__(self, folder, name, port, prefix, identity):
        self.name, self.port, self.prefix, self.identity = name, port, prefix, identity
        self.key = Ed25519PrivateKey.generate()
        self.seen, self.verified = [], []
        self.release, self.entered = Event(), []
        self.next_grant = None  # the grant with which /chain calls on
        self.availability = "available"
        application = {"workloadIdentity": identity, "authorizationOrigin": "https://localhost:8445", "services": {"origin": "https://localhost:8449"}}
        self.services = (RustServices(folder, application, self.key, CA) if PROGRAM.exists()
                         else Services.from_application(application, self.key.sign, cafile=CA))

    def readiness(self, challenge):
        now = int(time.time())
        text = ".".join(_encode(json.dumps(value).encode()) for value in ({"alg": "EdDSA", "typ": "JWT"}, {
            "iss": self.identity, "sub": self.identity, "aud": "fp.identity", "scope": "identity:workload-readiness",
            "iat": now, "nbf": now, "exp": now + 5, "jti": challenge}))
        return text + "." + _encode(self.key.sign(text.encode()))

    def answer(self, method, operation, headers, body):
        """The application's work: status and body."""
        self.seen.append((method, operation, headers))
        if operation == "/upload":
            return 200, b"{}"
        if operation.startswith("/destinations/") and headers.get("X-FP-Service-Call") is None:
            identifier = operation.removeprefix("/destinations/")
            return (200, json.dumps({"destinationId": identifier, "label": "Support", "availability": self.availability}).encode()
                    ) if identifier == "queue-1" else (404, b"{}")
        try:
            call = self.services.verify(headers.get("X-FP-Service-Call"), method, operation, body, headers.get("Authorization"))
        except Refused:
            return 403, b"{}"
        self.verified.append(call)
        told = {"caller": call.caller_plugin_id, "depth": call.depth, "member": call.member_id, "size": len(body),
                "destination": call.grant and call.grant.destination_id, "direction": call.grant and call.grant.direction}
        with handling(call):
            if operation == "/deliveries":
                part = self.services.call(call.grant.grant_id, "GET", "/deliveries/1/parts/body?offset=0&length=9")
                told["part"] = part.body.decode()
            elif operation == "/chain":
                try:
                    next_ = self.services.call(self.next_grant, "POST", "/chain")
                    told["next"] = next_.json()
                except ServiceError as error:
                    told["next"] = error.code
            elif operation in ("/hold", "/member/hold"):
                self.entered.append(operation)
                self.release.wait(15)
                return 200, bytes(FULL)
            elif operation in ("/slow", "/member/slow"):
                self.entered.append(operation)
                self.release.wait(15)
            elif operation.startswith("/deliveries/1/parts/"):
                return 200, b"the part."
            elif operation.startswith("/status/"):
                return int(operation[8:]), b'{"code":"PROVIDER_SAYS"}'
        return 200, json.dumps(told).encode()

    def server(self):
        application = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *_):
                pass

            def handle_one(self):
                assert self.connection.getpeercert()
                body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
                if self.path == "/.well-known/fp/readiness":
                    status, answer = 200, json.dumps({"proof": application.readiness(json.loads(body)["challenge"])}).encode()
                else:
                    assert self.path.startswith(application.prefix), self.path
                    status, answer = application.answer(self.command, self.path[len(application.prefix):], self.headers, body)
                try:
                    self.send_response(status)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(answer)))
                    self.end_headers()
                    self.wfile.write(answer)
                except OSError:
                    self.close_connection = True

            do_GET = do_POST = do_PUT = handle_one

        class Server(ThreadingHTTPServer):
            daemon_threads, request_queue_size = True, 64

        server = Server(("127.0.0.1", self.port), Handler)
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(CERT, KEY)
        context.load_verify_locations(cafile=CA)
        context.verify_mode = ssl.CERT_REQUIRED
        server.socket = context.wrap_socket(server.socket, server_side=True, do_handshake_on_connect=False)
        return server


def exercise(folder, organization, registry_command, registry_runtime, catalog, plugins, disable):
    """PLUGINS has the ID of each package by its short name. DISABLE withdraws the approval of one."""
    tls = ssl.create_default_context(cafile=CA)
    keys = {name: Ed25519PrivateKey.generate() for name in ("registry", "identity", "services", "delegate", "provider", "administration", "names", "writer", "reader")}
    files = {name: public_key(key, folder / f"live-{name}.pub") for name, key in keys.items()}

    def database(number, component, role):
        password = Path(f"/fixture/{number}-{role}").read_text().strip()
        path = folder / f"live-{component}-{role}"
        path.write_text(f"postgresql://fp_{component}_{role}:{password}@postgres/fp_{component}?sslrootcert={CA}")
        return path

    def signed(key, claims, kid=None):
        now = int(time.time())
        header = {"alg": "EdDSA", "typ": "JWT", **({"kid": kid} if kid else {})}
        text = ".".join(_encode(json.dumps(value).encode()) for value in (
            header, {"iat": now, "exp": now + 5, **({} if kid else {"nbf": now, "jti": str(uuid4())}), **claims}))
        return text + "." + _encode(key.sign(text.encode()))

    def ask(port, path, proof=None, body=None, method="POST", headers=None):
        connection = HTTPSConnection("localhost", port, context=tls, timeout=10)
        try:
            connection.request(method, path, body if isinstance(body, (bytes, type(None))) else json.dumps(body).encode(),
                               {**({"Authorization": "Bearer " + proof} if proof else {}), "Content-Type": "application/json", **(headers or {})})
            response = connection.getresponse()
            data = response.read()
            return response.status, json.loads(data) if data[:1] in (b"{", b"[") else data
        finally:
            connection.close()

    catalog("controller-key", "admit-gateway", "gateway", organization, "gateway-key", files["registry"])
    print(f"The applications use the {'Rust' if PROGRAM.exists() else 'Python'} SDK")
    with ExitStack() as stack:
        def run(command, port, **environment):
            process = stack.enter_context(service(command, dict(os.environ, **{name: str(value) for name, value in environment.items()})))
            await_ready(process, f"https://localhost:{port}/health/ready", tls)
            return process

        def start_registry():
            process = subprocess.Popen([registry_command, "serve-handoff"], env=dict(registry_runtime, FP_REGISTRY_LISTEN="127.0.0.1:8443"))
            stack.callback(process.wait)
            stack.callback(process.terminate)
            return process

        registry = start_registry()

        def resolve(plugin):
            path = f"/api/v1/plugins/{plugin}"
            proof = signed(keys["registry"], {"iss": "gateway", "sub": "gateway", "aud": "fp.registry", "scope": "registry:resolve-route",
                "org": organization, "request": "POST", "fence": sha256(path.encode()).hexdigest()}, "gateway-key")
            return ask(8443, "/internal/v1/registry/routes/resolve", proof, {"organization": organization, "method": "POST", "path": path})

        for _ in range(100):
            assert registry.poll() is None
            try:
                resolve(plugins["desk"])
                break
            except OSError:
                time.sleep(.05)
        routes, applications = {}, {}
        for number, (name, plugin) in enumerate(plugins.items()):
            status, routes[name] = resolve(plugin + "/receiver" if name == "helpdesk" else plugin)
            assert status == 200, (name, status, routes[name])
            applications[name] = Application(folder, plugin, 8451 + number, routes[name]["route"]["prefix"],
                                             routes[name]["destination"]["workloadIdentity"])
        courier, desk, helpdesk, single = (applications[name] for name in ("courier", "desk", "helpdesk", "single"))

        # Audit, with the key of Authorization as its only writer
        audit, audit_admin = "/app/fp-audit", dict(os.environ, FP_DATABASE_URL_FILE=str(database("first", "audit", "migration")))
        subprocess.run([audit, "migrate"], env=audit_admin, check=True)
        trust = {f"live-{name}": {"public_key_file": files[name], "scopes": [scope]} for name, scope in (("writer", "audit:write"), ("reader", "audit:read"))}
        for name, entry in trust.items():
            subprocess.run([audit, "workload-key", "admit", "fixture", name, entry["public_key_file"]], env=audit_admin, check=True)
        trust["live-writer"]["keys"] = {"default": trust["live-writer"].pop("public_key_file")}  # The writer names its key.
        (folder / "live-audit-trust").write_text(json.dumps(trust))
        start_audit = lambda: run(audit, 8448, FP_DATABASE_URL_FILE=database("first", "audit", "runtime"), FP_AUDIT_LISTEN="127.0.0.1:8448",
            FP_WORKLOAD_TRUST_FILE=folder / "live-audit-trust")
        audit_service = start_audit()

        # Identity: members with sessions, the Gateway, and the applications' readiness keys
        identity_admin = dict(os.environ, FP_DATABASE_URL_FILE=str(database("second", "identity", "migration")))
        identity = "/app/fp-identity"
        subprocess.run([identity, "migrate"], env=identity_admin, check=True)
        trust = {"live-gateway": {"public_key_file": files["identity"], "scopes": ["identity:delegate", "identity:delegate-on-behalf", "identity:inspect"]},
                 "admin-gateway": {"public_key_file": files["administration"], "scopes": ["identity:delegate", "identity:inspect"]},
                 "live-provider": {"public_key_file": files["provider"], "scopes": ["identity:establish"]},
                 "fp.authorization": {"public_key_file": files["names"], "scopes": ["identity:project-sharing-account-names"]}}
        for name, application in applications.items():
            trust[application.identity] = {"public_key_file": public_key(application.key, folder / f"live-{name}.pub"),
                                           "scopes": ["identity:workload-readiness"]}
        for name, entry in trust.items():
            subprocess.run([identity, "workload-key", "admit", "fixture", name, entry["public_key_file"]], env=identity_admin, check=True)
        (folder / "live-identity-trust").write_text(json.dumps(trust))

        def operator(*arguments):
            return subprocess.run([identity, "operator", "fixture", *arguments], env=identity_admin, check=True, capture_output=True,
                                  text=True).stdout.strip()

        operator("add-provider", "live", "urn:fp:live", "live-provider")
        operator("enable-provider", "live")
        members = [operator("create-user", f"Member {number}") for number in range(3)]
        for number, member in enumerate(members):
            operator("link", "live", f"member-{number}", member)
        start_identity = lambda: run(identity, 8444, FP_DATABASE_URL_FILE=database("second", "identity", "runtime"), FP_IDENTITY_LISTEN="127.0.0.1:8444",
            FP_WORKLOAD_TRUST_FILE=folder / "live-identity-trust", FP_DELEGATION_ISSUER="live-delegate",
            FP_DELEGATION_KEY_FILE=private_key(keys["delegate"], folder / "live-delegate.pem", Encoding.PEM))
        identity_service = start_identity()

        # Authorization: the members' rights and the applications' keys, admitted as the deployment controller does it
        authorization, admin = "/app/fp-authorization", dict(os.environ, FP_DATABASE_URL_FILE=str(database("third", "authorization", "migration")))
        subprocess.run([authorization, "migrate"], env=admin, check=True)
        platform = {"live-delegate": {"public_key_file": files["delegate"], "scopes": ["authorization:check"]},
                    "live-services": {"public_key_file": files["services"], "scopes": ["authorization:service-gateway"]}}
        for name, entry in platform.items():
            subprocess.run([authorization, "workload-key", "admit", "fixture", name, entry["public_key_file"]], env=admin, check=True)
        (folder / "live-authorization-trust").write_text(json.dumps(platform))
        permissions = {name: route["route"]["permission"] for name, route in routes.items()}
        (folder / "live-ceiling").write_text(json.dumps({"allow": [MANAGE, *permissions.values()]}))

        def policy(revision, desk_allowed=True):
            rights = [(MANAGE, "fp.authorization", "platform.organization", organization)] + [
                (permissions[name], plugins[name], "platform.route", route["route"]["routeId"]) for name, route in routes.items()
                if desk_allowed or name != "desk"]
            (folder / "live-policy").write_text(json.dumps({
                "organization": {"allow": [MANAGE, *permissions.values()]}, "groups": {},
                "members": {member: {"groupIds": [], "scopes": {"allow": [MANAGE, *permissions.values()]}} for member in members},
                "entitlements": [{"actorId": member, "effect": "allow", "action": action, "resource": {
                    "organizationId": organization, "owner": owner, "type": kind, "id": identifier, "capabilityVersion": "1.0.0"}}
                    for member in members for action, owner, kind, identifier in rights if (member, action) != (members[2], MANAGE)]}))
            subprocess.run([authorization, "install-policy", "fixture", organization, str(revision), str(folder / "live-policy")], env=admin,
                           check=True, stdout=subprocess.DEVNULL)

        policy(0)
        state = stack.enter_context(psycopg.connect(Path(admin["FP_DATABASE_URL_FILE"]).read_text(), autocommit=True))
        for name, application in applications.items():
            pem = application.key.public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo).decode()
            assert state.execute("SELECT admit_controller_workload_key(%s,%s,'authorization:sharing-directory',%s,%s,'fixture')",
                                 (application.identity, "".join(pem.split()), organization, plugins[name])).fetchone() == ("ADMITTED",)
        (folder / "live-directory").write_text("[]")
        (folder / "live-cursor").write_bytes(os.urandom(32))
        start_authorization = lambda: run(authorization, 8445, FP_DATABASE_URL_FILE=database("third", "authorization", "runtime"), FP_AUTHORIZATION_LISTEN="127.0.0.1:8445",
            FP_WORKLOAD_TRUST_FILE=folder / "live-authorization-trust", FP_INSTALLATION_CEILING_FILE=folder / "live-ceiling",
            FP_DELEGATION_ISSUER="live-delegate", FP_SETTINGS_GATEWAY_ISSUER="admin-gateway",
            FP_SHARING_DIRECTORY_ADMISSION_FILE=folder / "live-directory", FP_SHARING_IDENTITY_ORIGIN="https://localhost:8444", FP_SHARING_IDENTITY_CA_FILE=CA,
            FP_SHARING_IDENTITY_KEY_FILE=private_key(keys["names"], folder / "live-names.pem", Encoding.PEM), FP_SHARING_CURSOR_KEY_FILE=folder / "live-cursor",
            FP_AUDIT_ORIGIN="https://localhost:8448", FP_AUDIT_CA_FILE=CA, FP_AUDIT_ISSUER="live-writer",
            FP_AUDIT_KEY_FILE=private_key(keys["writer"], folder / "live-writer.pem", Encoding.PEM))
        authorization_service = start_authorization()

        # The Gateway and the applications
        client = folder / "live-client.pem"
        client.write_bytes(Path(CERT).read_bytes() + Path(KEY).read_bytes())
        scoped = lambda issuer, name, kid: {"issuer": issuer, "keyId": kid, "privateKeyFile": private_key(keys[name], folder / f"live-{name}.der", Encoding.DER)}
        authority = lambda port: {"origin": f"https://localhost:{port}", "caFile": CA}
        for principal, name, kid, file in (("live-gateway", "identity", "identity-key", "live-identity-trust"),
                                           ("admin-gateway", "administration", "administration-key", "live-identity-trust"),
                                           ("live-services", "services", "services-key", "live-authorization-trust")):
            current = json.loads((folder / file).read_text())
            current[principal]["keys"] = {kid: files[name]}
            (folder / "live-next").write_text(json.dumps(current))
            (folder / "live-next").replace(folder / file)
        (folder / "live-gateway.json").write_text(json.dumps({
            "publicOrigin": "https://localhost:8446", "registry": authority(8443), "identity": authority(8444), "authorization": authority(8445),
            "registryKey": scoped("gateway", "registry", "gateway-key"), "identityKey": scoped("live-gateway", "identity", "identity-key"),
            "sessionKey": scoped("live-gateway", "identity", "identity-key"),
            "serviceKey": scoped("live-services", "services", "services-key"),
            "workloads": {application.identity: {"origin": f"https://localhost:{application.port}", "caFile": CA, "clientIdentityFile": str(client),
                "candidate": routes[name]["destination"]["candidate"], "image": routes[name]["destination"]["image"]}
                for name, application in applications.items()}}))
        for application in applications.values():
            server = stack.enter_context(application.server())
            Thread(target=server.serve_forever, daemon=True).start()
            stack.callback(server.shutdown)
        start_gateway = lambda: stack.enter_context(service("/app/fp-gateway", dict(os.environ, FP_GATEWAY_CONFIG_FILE=str(folder / "live-gateway.json"),
            FP_GATEWAY_LISTEN="127.0.0.1:8446", FP_GATEWAY_SERVICES_LISTEN="127.0.0.1:8449")))
        gateway = start_gateway()
        for _ in range(100):
            assert gateway.poll() is None
            try:
                assert ask(8449, "/", method="GET")[0] == 404
                break
            except OSError:
                time.sleep(.05)

        administrative = json.loads((folder / "live-gateway.json").read_text())
        del administrative["serviceKey"]
        (folder / "live-administration.json").write_text(json.dumps({**administrative, "administrationOnly": True,
            "publicOrigin": "https://administration.example", "applicationOrigin": "https://localhost:8446",
            "identityKey": scoped("admin-gateway", "administration", "administration-key"),
            "sessionKey": scoped("admin-gateway", "administration", "administration-key")}))
        admin_gateway = stack.enter_context(service("/app/fp-gateway", dict(os.environ, FP_GATEWAY_LISTEN="127.0.0.1:8447",
            FP_GATEWAY_CONFIG_FILE=str(folder / "live-administration.json"))))
        for _ in range(100):
            assert admin_gateway.poll() is None
            try:
                ask(8447, "/", method="GET")
                break
            except OSError:
                time.sleep(.05)

        def session(number):
            proof = signed(keys["provider"], {"iss": "live-provider", "sub": f"member-{number}", "aud": "fp.identity", "scope": "identity:establish",
                                              "provider_id": "live", "upstream_issuer": "urn:fp:live"})
            status, value = ask(8444, "/internal/v1/identity/sessions", proof)
            assert status == 201, (status, value)
            return value["handle"]

        def delegation(handle, name):
            """What the Gateway sends to an application with a member's request."""
            proof = signed(keys["identity"], {"iss": "live-gateway", "sub": "live-gateway", "aud": "fp.identity", "scope": "identity:delegate"})
            status, value = ask(8444, "/internal/v1/identity/delegations", proof, {"handle": handle, "organizationId": organization,
                "action": permissions[name], "resourceOwner": plugins[name], "resourceType": "platform.route",
                "resourceId": routes[name]["route"]["routeId"], "capabilityVersion": "1.0.0"})
            assert status == 200, value
            return value["proof"]

        def manage(what, body, by="admin-gateway"):
            data = json.dumps(body).encode()
            proof = signed(keys["delegate"], {"iss": "live-delegate", "sub": members[0], "aud": "fp.authorization", "scope": "authorization:check",
                "organization_id": organization, "action": MANAGE, "resource_owner": "fp.authorization", "resource_type": "platform.organization",
                "resource_id": organization, "capability_version": "1.0.0", "delegated_by": by, "command_digest": _encode(sha256(data).digest())})
            status, value = ask(8445, "/internal/v1/authorization/service-grants" + what, proof, data)
            assert status == 200, (what, status, value)
            return value["grant"]

        def grant(interface, consumer="courier", provider="desk", destination="queue-1", directions=("call", "return")):
            asked = manage("", {"requestId": str(uuid4()), "consumer": plugins[consumer], "provider": plugins[provider], "interface": interface, "major": 1,
                "destinationId": destination, "directions": list(directions), "consumerInstallation": 1, "providerInstallation": 1})
            assert courier.services.grant_states([asked["grantId"]]).grants[0].state == "requested"
            manage("/confirm", {"grantId": asked["grantId"], "revision": asked["revision"], "consumerInstallation": 1, "providerInstallation": 1})
            return asked["grantId"]

        def fails(kind, code, action, *arguments, **options):
            try:
                action(*arguments, **options)
            except ServiceError as error:
                assert (type(error), error.code) == (kind, code), (type(error).__name__, error.code, "instead of", kind.__name__, code)
            else:
                raise AssertionError(f"{code} expected")

        # A grant from the request in the page to its withdrawal, for people with the permission and without it
        people = [session(0), session(2)]
        def page(method, path, body=None, port=8446, member=0):
            origin = "https://administration.example" if port == 8447 else "https://localhost:8446"
            return ask(port, path, None, body if body is not None else b"", method, {"Host": origin.removeprefix("https://"), "Origin": origin,
                       "Cookie": f"__Host-fp_session={people[member]}", "X-FP-Organization": organization})
        base, administration = "/api/v1/services/grants", "/api/v1/admin/connections"
        status, found = page("GET", f"/api/v1/services/providers?consumer={plugins['courier']}&interface=fp.mail.receiver&major=1", member=1)
        assert status == 200 and [item["pluginId"] for item in found["providers"]] == [plugins["desk"], plugins["helpdesk"]], (status, found)
        assert {"method": "GET", "path": "/destinations/{destinationId}"} in found["providers"][0]["operations"], found
        # One provider offers on its own root, the other on a route below it.
        assert [item["path"] for item in found["providers"]] == [f"/api/v1/plugins/{plugins['desk']}", f"/api/v1/plugins/{plugins['helpdesk']}/receiver"], found
        for item in found["providers"]:
            assert page("GET", item["path"] + "/destinations/queue-1", member=1)[1]["destinationId"] == "queue-1", item
        wanted = {"requestId": str(uuid4()), "consumer": plugins["courier"], "provider": plugins["desk"], "interface": "fp.mail.receiver", "major": 1,
                  "destinationId": "queue-1", "directions": ["call", "return"]}
        asked = len(desk.seen)
        assert page("POST", base, wanted, member=1)[0] == 403 and page("GET", base, member=1)[0] == 403
        assert len(desk.seen) == asked, "the provider is not asked for somebody without the permission"
        assert page("POST", base, {**wanted, "destinationId": "queue-2"})[0] == 403
        desk.availability = "unavailable"
        assert page("POST", base, wanted) == (409, {"code": "DESTINATION_UNAVAILABLE"})
        desk.availability = "available"
        status, requested = page("POST", base, wanted)
        assert (status, requested["state"], requested["createdBy"]) == (200, "requested", members[0]), (status, requested)
        assert page("POST", base, wanted) == (200, requested)
        # The proof that the provider gets for its question about the destination opens nothing else, from either Gateway.
        def given():
            return desk.seen[-1][2]["Authorization"].removeprefix("Bearer ")
        def onwards(proof):
            return desk.services.call_for_member(proof, plugins["courier"], COURIER_TOOLS, 1, "POST", "/member/echo")
        fails(Refused, "CALL_DENIED", onwards, given())
        path, revision = f"{administration}/{requested['grantId']}", {"revision": requested["revision"]}
        fails(Refused, "NOT_CONFIRMED", courier.services.call, requested["grantId"], "POST", "/deliveries")
        assert page("POST", path + "/confirm", revision)[0] == 404, "only the administrative Gateway confirms"
        refused = page("POST", path + "/confirm", revision, 8447, member=1)
        assert refused[0] == 403, refused
        status, shown = page("GET", administration, port=8447)
        assert status == 200 and [(item["destinationLabel"], item["requesterName"]) for item in shown["connections"]] == [("Support", "Member 0")], (status, shown)
        assert "Member 0" not in json.dumps(page("GET", base)[1]), "an application learns no name"
        fails(Refused, "CALL_DENIED", onwards, given())
        assert onwards(delegation(people[0], "desk")).json()["member"] == members[0]
        policy(1, desk_allowed=False)
        assert page("POST", path + "/confirm", revision, 8447)[0] == 403
        policy(2)
        status, confirmed = page("POST", path + "/confirm", revision, 8447)
        assert (status, confirmed["state"], confirmed["confirmedBy"]) == (200, "valid", members[0]), (status, confirmed)
        assert page("POST", path + "/confirm", revision, 8447) == (200, confirmed)
        assert courier.services.grant_states([requested["grantId"]]).allows(requested["grantId"])
        status, withdrawn = page("DELETE", f"{base}/{requested['grantId']}?revision={confirmed['revision']}")
        assert (status, withdrawn["state"]) == (200, "withdrawn"), (status, withdrawn)
        fails(Refused, "GRANT_WITHDRAWN", courier.services.call, requested["grantId"], "POST", "/deliveries")
        print("PASS live: people request a grant in the page, confirm it in the administration, and withdraw it, each with their own access")

        # Discovery, a grant and its state
        assert [item.plugin_id for item in courier.services.providers("fp.mail.receiver", 1)] == [plugins["desk"], plugins["helpdesk"]]
        fails(Unavailable, "INTERFACE_UNAVAILABLE", desk.services.providers, "fp.mail.receiver", 1)
        mail, tools = grant("fp.mail.receiver"), grant(TOOLS, destination="tools", directions=("call",))
        back = grant(COURIER_TOOLS, "desk", "courier", "tools", ("call",))
        courier.next_grant, desk.next_grant = tools, back
        states = courier.services.grant_states([mail, str(uuid4())])
        assert states.allows(mail) and [item.state for item in states.grants] == ["valid", "unknown"]
        assert (states.grants[0].provider, states.grants[0].destination_id, states.grants[0].directions) == (plugins["desk"], "queue-1", ("call", "return"))
        assert desk.services.grant_states([mail]).allows(mail) and helpdesk.services.grant_states([mail]).grants[0].state == "unknown"
        print("PASS live: an application finds the providers of its interface, and both sides of a grant see its state and target")

        # A delivery, with a call back while it is handled
        answer = courier.services.call(mail, "POST", "/deliveries", body=b'{"messageId":"1"}', content_type="application/json", idempotency_key="1")
        assert answer.status == 200 and answer.json() == {"caller": plugins["courier"], "depth": 1, "member": None, "size": 17,
            "destination": "queue-1", "direction": "call", "part": "the part."}, answer
        assert (courier.verified[-1].caller_plugin_id, courier.verified[-1].depth, courier.verified[-1].grant.direction) == (plugins["desk"], 2, "return")
        headers = desk.seen[-1][2]
        assert headers["Idempotency-Key"] == "1" and headers["Authorization"] is None and headers["X-FP-Content-Digest"] is None
        answer = courier.services.call(grant("fp.mail.receiver", provider="helpdesk"), "POST", "/deliveries", body=b"{}")
        assert answer.status == 200 and answer.json()["part"] == "the part." and helpdesk.seen[-1][1] == "/deliveries", answer
        chain = courier.services.call(tools, "POST", "/chain").json()
        assert (chain["depth"], chain["next"]["depth"], chain["next"]["next"]["depth"], chain["next"]["next"]["next"]) == (1, 2, 3, "LOOP_LIMIT"), chain
        refusal = courier.services.call(tools, "GET", "/status/409")
        assert (refusal.status, refusal.json()["code"]) == (409, "PROVIDER_SAYS")
        print("PASS live: a delivery reaches the grant's destination, at a provider's own root and below it, the provider reads back, and a fourth call in a row is refused")

        # What a grant does not allow
        fails(Refused, "OPERATION_UNKNOWN", courier.services.call, tools, "GET", "/private")
        fails(Refused, "OPERATION_UNKNOWN", courier.services.call, tools, "POST", "/member/echo")
        fails(Refused, "OPERATION_UNKNOWN", courier.services.call, mail, "GET", "/deliveries/1/parts/body?offset=0&length=9")
        fails(Refused, "GRANT_UNKNOWN", helpdesk.services.call, tools, "POST", "/echo")
        fails(Refused, "GRANT_UNKNOWN", courier.services.call, str(uuid4()), "POST", "/echo")
        path = f"/internal/v1/services/grants/{tools}/echo"
        assert ask(8446, path)[0] == 404 and ask(8449, routes["desk"]["route"]["prefix"])[0] == 404
        empty = {"X-FP-Content-Digest": _encode(sha256(b"").digest())}
        assert ask(8449, path, headers=empty) == (401, {"class": "retry", "code": "PROOF_INVALID"})
        assert ask(8449, path, "a.b.c", headers=empty) == (401, {"class": "retry", "code": "PROOF_INVALID"})
        # A request that reached the application without a token, as from the browser's side, is no call.
        assert desk.answer("POST", "/echo", {}, b"")[0] == 403
        print("PASS live: other operations, other applications, requests without a proof and the public listener get nothing")

        # For a member
        handle = session(0)
        def for_member(action, handle=handle, by="courier", caller=courier):
            return caller.services.call_for_member(delegation(handle, by), plugins["desk"], TOOLS, 1, "POST", f"/member/{action}", body=b"x")
        assert for_member("echo").json() == {"caller": plugins["courier"], "depth": 1, "member": members[0], "size": 1, "destination": None, "direction": None}
        fails(Refused, "CALL_DENIED", for_member, "echo", by="single")
        policy(3, desk_allowed=False)
        fails(Refused, "CALL_DENIED", for_member, "echo")
        policy(4)
        start = time.monotonic()
        desk.release.clear()
        fails(Unknown, "OUTCOME_UNKNOWN", for_member, "slow")
        assert 4 < time.monotonic() - start < 6, time.monotonic() - start
        print("PASS live: a call for a member has exactly the member's right at the provider, and at most five seconds")

        # Endings of a running call
        def running(action, label):
            desk.release.clear()
            desk.entered.clear()
            with ThreadPoolExecutor(max_workers=1) as pool:
                call = pool.submit(courier.services.call, tools, "GET", "/slow")
                while not desk.entered:
                    assert not call.done(), call.result()
                    time.sleep(.01)
                action()
                ended = time.monotonic()
                fails(Unknown, "OUTCOME_UNKNOWN", call.result, 10)
                ended = time.monotonic() - ended
            desk.release.set()
            assert ended < 5, ended
            print(f"PASS live: {label} ends a running call after {ended*1000:.0f} ms, and its outcome is unknown")

        current = next(item for item in courier.services.grant_states([tools]).grants)
        running(lambda: manage("/withdraw", {"grantId": tools, "revision": current.revision}), "the withdrawal of its grant")
        fails(Refused, "GRANT_WITHDRAWN", courier.services.call, tools, "POST", "/echo")
        assert courier.services.grant_states([tools]).grants[0].reason == "GRANT_WITHDRAWN"
        tools = grant(TOOLS, destination="tools", directions=("call",))

        # Full load: every byte for calls, and the slots for uploads of one organization
        state.execute("DELETE FROM service_call_rate")
        peak = lambda field="VmHWM": int(next(line.split()[1] for line in Path(f"/proc/{gateway.pid}/status").read_text().splitlines()
                                            if line.startswith(field))) // 1024
        before = peak("VmRSS")
        for application in (desk, courier):
            application.release.clear()
            application.entered.clear()
        handles = [session(number) for number in range(3)]
        uploads = []
        for number in range(16):
            upload = HTTPSConnection("localhost", 8446, context=tls, timeout=30)
            upload.putrequest("PUT", desk.prefix + "/upload")
            for name, value in (("Cookie", "__Host-fp_session=" + handles[number // 6]), ("X-FP-Organization", organization),
                                ("Origin", "https://localhost:8446"), ("Content-Length", str(FULL))):
                upload.putheader(name, value)
            upload.endheaders()
            upload.send(bytes(FULL - 1))
            uploads.append(upload)
        large = bytes(FULL)
        with ThreadPoolExecutor(max_workers=8) as pool:
            granted = [pool.submit(courier.services.call, tools, "POST", "/hold", body=large) for _ in range(3)]
            granted += [pool.submit(desk.services.call, back, "POST", "/hold", body=large) for _ in range(3)]
            limit = time.monotonic() + 10
            while len(desk.entered) + len(courier.entered) < 6:
                assert time.monotonic() < limit and not any(call.done() for call in granted), [call.exception() for call in granted if call.done()]
                time.sleep(.02)
            fails(Retry, "CALL_LIMIT", courier.services.call, tools, "POST", "/echo")
            fails(Retry, "CALL_LIMIT", helpdesk.services.call, mail_helpdesk := grant("fp.mail.receiver", provider="helpdesk"), "GET",
                  "/deliveries/1/parts/body?offset=0&length=9")
            of_members = [pool.submit(lambda number=number: single.services.call_for_member(delegation(handles[number], "single"), plugins["desk"], TOOLS, 1,
                          "POST", "/member/hold", body=large)) for number in range(2)]
            while len(desk.entered) + len(courier.entered) < 8:
                assert time.monotonic() < limit and not any(call.done() for call in of_members), [call.exception() for call in of_members if call.done()]
                time.sleep(.02)
            for application in (desk, courier):
                application.release.set()
            answers = [call.result(20) for call in of_members + granted]
        assert all(len(answer.body) == FULL for answer in answers)
        for upload in uploads:
            upload.send(b"x")
            assert upload.getresponse().status == 200
            upload.close()
        print(f"MEASURE live: Gateway with 8 full calls and 16 full uploads used at most {peak()} MiB, {before} MiB before")
        assert peak() < 256, peak()
        assert helpdesk.services.call(mail_helpdesk, "GET", "/deliveries/1/parts/body?offset=0&length=9").body == b"the part."
        print("PASS live: calls over the limit are refused at once, members keep their share, and everything is free again afterwards")

        # Each service ends without a warning and comes back. Nothing is granted while it is away.
        def end(process):
            process.kill()
            process.wait(10)

        def restarted(name, process, start):
            of_member = delegation(session(0), "courier")
            if name == "Identity":
                # Its loss leaves calls by a grant alone; a member's call needs it.
                end(process)
                fails(Retry, "PLATFORM_UNAVAILABLE", courier.services.call_for_member, of_member, plugins["desk"], TOOLS, 1, "POST",
                      "/member/lost", body=b"x")
                assert courier.services.call(tools, "POST", "/echo").json()["member"] is None
            else:
                running(lambda: end(process), f"the loss of {name}")
                fails(Retry, "PLATFORM_UNAVAILABLE", courier.services.call, tools, "POST", "/lost")
            process, limit = start(), time.monotonic() + 15
            while True:
                try:
                    courier.services.call(tools, "POST", "/echo")
                    for_member("echo", session(0))
                    break
                except (Retry, Unavailable, OSError):
                    assert process.poll() is None and time.monotonic() < limit, f"no call after the return of {name}"
                    time.sleep(.2)
            assert courier.services.grant_states([tools]).allows(tools)
            print(f"PASS live: without {name} {'a call for a member' if name == 'Identity' else 'a call by grant'} gets PLATFORM_UNAVAILABLE, "
                  "and after its return calls work with the same grant")
            return process

        state.execute("DELETE FROM service_call_rate")
        # Audit is away the whole time. Calls do not need it.
        end(audit_service)
        registry = restarted("the Registry", registry, start_registry)
        authorization_service = restarted("Authorization", authorization_service, start_authorization)
        gateway = restarted("the Gateway", gateway, start_gateway)
        identity_service = restarted("Identity", identity_service, start_identity)
        away = grant(TOOLS, destination="away", directions=("call",))

        # A disabled application, and a withdrawn key
        assert desk.services.grant_states([]).application_active
        running(lambda: disable("desk"), "disabling the provider")
        assert courier.services.grant_states([tools]).grants[0].reason == "PROVIDER_INACTIVE"
        fails(Unavailable, "PROVIDER_INACTIVE", courier.services.call, tools, "POST", "/echo")
        assert not desk.services.grant_states([tools]).application_active and not desk.services.grant_states([]).application_active
        assert courier.services.grant_states([]).application_active
        subprocess.run([authorization, "workload-key", "withdraw", "fixture", courier.identity, str(folder / "live-courier.pub")], env=admin, check=True)
        fails(Retry, "PROOF_INVALID", courier.services.providers, "fp.mail.receiver", 1)
        print("PASS live: a disabled provider is named as the reason, and a withdrawn key can ask nothing")

        # Nothing else calls these operations, so a request that arrived late would be seen here too.
        assert not [operation for _, operation, _ in desk.seen if operation in ("/lost", "/member/lost")]
        print("PASS live: no call that was made while a service was away has reached the provider")

        # An update by the installer carries access over (PRD 0102). Its record goes to Audit the same way.
        first, action = plugins["courier"], permissions["courier"]
        replacements = [{"from": action, "fromRouteId": routes["courier"]["route"]["routeId"], "action": f"{first}.carried",
                         "routeId": routes["courier"]["route"]["routeId"]}]
        assert state.execute("SELECT carry_permissions(%s,'fp.installer',%s,%s::jsonb,'1.0.1')", (organization, first, json.dumps(replacements))).fetchone()[0]
        [(carried, carried_at)] = state.execute("SELECT event_id::text,occurred_at FROM policy_operator_journal WHERE event_id IS NOT NULL").fetchall()

        # The records arrive once Audit is back, in the ledger of their organization
        waiting = {row[0] for row in state.execute("SELECT event_id::text FROM service_event WHERE delivered_at IS NULL")}
        of_away = {row[0] for row in state.execute("SELECT event_id::text FROM service_event WHERE grant_id=%s", (away,))}
        assert len(of_away) == 2 and of_away <= waiting, (of_away, waiting)
        audit_service = start_audit()
        limit = time.monotonic() + 30
        while state.execute("SELECT count(*) FROM service_events_waiting()").fetchone()[0]:
            assert time.monotonic() < limit, state.execute("SELECT action,code,refusal FROM service_event WHERE delivered_at IS NULL").fetchall()
            time.sleep(.2)
        proof = signed(keys["reader"], {"iss": "live-reader", "sub": members[0], "aud": "fp.audit", "scope": "audit:read", "organization_id": organization})
        status, page_of = ask(8448, f"/api/v1/audit/records?organizationId={organization}&limit=100", proof, method="GET")
        assert status == 200, page_of
        records = {item["id"]: item for item in page_of["items"]}
        installer = records.pop(carried)
        assert [installer.get(name) for name in ("actorId", "action", "outcome", "target", "consumer", "provider", "code")] == [
            "fp.installer", "fp.permissions.replace", "success", first, None, None, None], installer
        assert datetime.fromisoformat(installer["occurredAt"]) == carried_at and "carried" not in json.dumps(installer), installer
        assert not state.execute("SELECT 1 FROM service_event WHERE delivered_at IS NULL").fetchall()
        assert state.execute("SELECT delivered_at IS NOT NULL FROM policy_operator_journal WHERE event_id=%s", (carried,)).fetchone() == (True,)
        print("PASS live: Audit has what an update by the installer carried over, without the permissions themselves")
        stored = state.execute("SELECT event_id::text,action,grant_id::text,consumer,provider,actor::text,code,occurred_at FROM service_event").fetchall()
        assert set(records) == {row[0] for row in stored}, (len(records), len(stored))
        for event, action, found_grant, consumer, provider, actor, code, occurred in stored:
            record, refused = records[event], action == "fp.services.call"
            assert (record["action"], record["target"], record.get("code"), record["outcome"]) == (
                action, found_grant or consumer, code, "denied" if refused else "success"), record
            assert record["actorId"] == (actor or (consumer if refused else "fp.authorization")), record
            assert datetime.fromisoformat(record["occurredAt"]) == occurred, (record, occurred)
            if not refused:
                assert (record["consumer"], record["provider"]) == (consumer, provider), record
        assert {"fp.services.grant.confirm", "fp.services.grant.withdraw", "fp.services.call"} <= {item["action"] for item in records.values()}
        print(f"PASS live: Audit has all {len(records)} records about grants and refused calls, {len(waiting)} of them from the time when it was away")
