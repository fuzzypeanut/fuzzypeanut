"""Signed synthetic UI package for browser catalog and mount conformance."""
from base64 import urlsafe_b64decode, urlsafe_b64encode
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from shutil import copyfile
import os
from pathlib import Path
import ssl
from sqlite3 import connect as open_settings
import time
from threading import Thread
from uuid import UUID, uuid4

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat, load_pem_public_key
from psycopg import connect


def encoded(data):
    return urlsafe_b64encode(data).decode().rstrip("=")


def prepare(folder, admin, registry_url):
    plugin = "org.fuzzypeanut.calendar"
    # PRD 0054. The same consumer with its optional capability, plus a second package that claims to implement it.
    test_switch = os.environ.get("FP_TEST_PROVIDER_SWITCH") == "1"
    test_optional = os.environ.get("FP_TEST_OPTIONAL_BINDINGS") == "1" or test_switch
    test_navigation = os.environ.get("FP_TEST_APP_NAVIGATION") == "1"
    test_actions = os.environ.get("FP_TEST_CONTEXTUAL_ACTIONS") == "1"
    org = "org-household"
    blobs = folder / "blobs"
    blobs.mkdir()
    def stage(data):
        digest = sha256(data).hexdigest()
        (blobs / digest).write_bytes(data)
        return {"digest":"sha256:"+digest,"size":len(data)}

    fixture = b"""
export async function mount(container, context) {
  if (context.textRequest) {
    // PRD 0103 test provider: it answers with the same text in capitals and asks nobody.
    const given = document.createElement('p');
    given.textContent = context.textRequest.text;
    const replace = document.createElement('button');
    replace.type = 'button';
    replace.textContent = 'Replace';
    replace.addEventListener('click', () => context.textRequest.finish({text: context.textRequest.text.toUpperCase()}));
    container.append(given, replace);
    return {unmount() { container.replaceChildren(); }};
  }
  sessionStorage.setItem('fixture.context', JSON.stringify({keys: Object.keys(context).sort(), user: context.user}));
  const label = document.createElement('p');
  // A service that is busy answers 503 for a moment. Only a refusal, or the failure below, may end this mount.
  let response;
  while (!response) {
    try { response = await context.request("/summary"); }
    catch (error) {
      if (!(error.status >= 500) || context.signal?.aborted) throw error;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  }
  if (response.status !== "fixture-ready") throw new Error("Application API unavailable");
  label.textContent = 'Signed fixture module in ' + context.organization;
  const toolbar = document.createElement('div');
  toolbar.className = 'fp-actions';
  toolbar.setAttribute('role', 'toolbar');
  toolbar.setAttribute('aria-label', 'Fixture application actions');
  const agenda = document.createElement('button');
  agenda.type = 'button';
  agenda.textContent = 'View fixture agenda';
  agenda.addEventListener('click', () => context.navigate('/agenda?day=today'), {signal: context.signal});
  toolbar.append(agenda);
  const heading = document.createElement('h1');
  heading.textContent = context.location?.startsWith('/agenda') ? 'Fixture agenda' : 'Calendar fixture';
  container.append(heading, toolbar, label);
  const optional = document.createElement('p');
  optional.textContent = 'Fixture provider available';
  context.subscribeOptionalCapabilities?.(bindings => {
    if (bindings['org.fuzzypeanut.provider.events']) toolbar.append(optional);
    else optional.remove();
  });
  if (context.textAssistant && sessionStorage.getItem('fixture.text') === 'yes') {
    // PRD 0103 test host: a command only if somebody provides the interface.
    const [provider] = await context.services.providers('fp.ai.text-generation', 1);
    const note = document.createElement('p');
    note.className = 'fixture-text';
    note.textContent = 'text of a member';
    container.append(note);
    if (provider) {
      const rewrite = document.createElement('button');
      rewrite.type = 'button';
      rewrite.textContent = 'Rewrite this text';
      rewrite.addEventListener('click', async () => {
        const result = await context.textAssistant.open(provider.pluginId, {text: note.textContent, use: 'replace'});
        if (result) note.textContent = result.text;
      }, {signal: context.signal});
      toolbar.append(rewrite);
    }
  }
  if (context.action) {
    const received = document.createElement('p');
    received.className = 'fixture-received';
    received.textContent = context.action.handler + ' ' + JSON.stringify(context.action.values);
    container.append(received);
  }
  if (context.actions && sessionStorage.getItem('fixture.actions') === 'yes') {
    // PRD 0042 test host: one honest menu with extra options the Shell must ignore, and anchors that try to name
    // a destination, another point, a plugin or a node outside the host; the Shell must draw nothing in those.
    const values = () => JSON.parse(sessionStorage.getItem('fixture.action-values') ?? '{}');
    const pointId = 'org.fuzzypeanut.calendar.event-actions';
    window.fixtureProviders = [];
    window.fixtureStopped = 0;
    const stop = context.actions.subscribeProviders(pointId, () => { window.fixtureStopped++; });
    stop();
    context.actions.subscribeProviders(pointId, ids => {
      if (!Object.isFrozen(ids)) throw new Error('mutable provider list');
      window.fixtureProviders.push(ids);
    });
    const honest = document.createElement('div');
    honest.className = 'fixture-actions';
    container.append(honest);
    context.actions.mount(honest, {point: 'org.fuzzypeanut.calendar.event-actions', values,
      plugin: 'org.fuzzypeanut.provider', path: '/escape', url: 'https://example.invalid/', organization: 'org-work',
      action: 'org.fuzzypeanut.provider/open-fixture'});
    const refused = [['plugin', 'org.fuzzypeanut.provider'], ['action', 'org.fuzzypeanut.provider/open-fixture'],
      ['path', '/apps/org-household/org.fuzzypeanut.provider/'], ['url', 'https://example.invalid/'],
      ['foreign-point', 'org.fuzzypeanut.provider.event-actions']];
    for (const [name, point] of refused) {
      const anchor = document.createElement('div');
      anchor.className = 'fixture-refused';
      anchor.dataset.case = name;
      container.append(anchor);
      context.actions.mount(anchor, {point, values});
    }
    const outside = document.createElement('div');
    outside.className = 'fixture-refused';
    outside.dataset.case = 'outside';
    document.body.append(outside);
    context.actions.mount(outside, {point: 'org.fuzzypeanut.calendar.event-actions', values});
    context.signal?.addEventListener('abort', () => outside.remove());
  }
  if (sessionStorage.getItem('fixture.fail-mount') === 'yes') {
    sessionStorage.removeItem('fixture.fail-mount');
    throw new Error('Synthetic mount failure');
  }
  return {unmount() {
    const count = Number(sessionStorage.getItem('fixture.unmounts') ?? '0');
    sessionStorage.setItem('fixture.unmounts', String(count + 1));
    container.replaceChildren();
    const draft = sessionStorage.getItem('fixture.draft');
    if (draft === 'hangs') return new Promise(() => {});
    if (draft === 'slow') return new Promise(resolve => setTimeout(() => {
      sessionStorage.setItem('fixture.draft', 'stored');
      resolve();
    }, 400));
  }};
}
"""
    if os.environ.get("FP_TEST_PUBLIC_STYLING") == "1":
        fixture = fixture.replace(b"  return {unmount() {", b"  mountStylingExample(container, context);\n  return {unmount() {")
        example = Path("/shell-tests/styling-example.mjs").read_bytes()
        fixture += example.replace(b"export function mount(", b"function mountStylingExample(", 1)
    module = stage(fixture)
    config = stage(b'{"architecture":"amd64","os":"linux"}')
    layer = stage(b'declared synthetic workload layer')
    image = stage(json.dumps({"schemaVersion":2,"mediaType":"application/vnd.oci.image.manifest.v1+json",
                             "config":config,"layers":[layer]}).encode())
    manifest = json.loads(Path("/contracts/fixtures/application.json").read_text())
    manifest["name"] = "Calendar"
    manifest["services"] = manifest["services"][:1]
    service = manifest["services"][0]
    service.pop("migration", None)
    service["storage"] = {"database":False}
    service["image"]["digest"] = image["digest"]
    manifest["dependencies"] = []
    manifest["capabilities"]["consumed"] = []
    manifest["registrations"]["contributions"] = []
    manifest["events"]["subscribed"] = []
    def bind(value):
        if isinstance(value, dict):
            if "path" in value and "digest" in value:
                value["digest"] = module["digest"]
            for item in value.values():
                bind(item)
        elif isinstance(value, list):
            for item in value:
                bind(item)
    bind(manifest)
    test_declarations = os.environ.get("FP_TEST_SETTINGS_DECLARATIONS") == "1"
    settings_path = f"/api/v1/plugins/{plugin}/settings"
    test_managed = os.environ.get("FP_TEST_SERVER_SETTINGS") == "1"
    if test_managed:
        manifest["settings"] = [
            {"id":plugin+".digest", "title":"Email digest", "description":"Send a daily digest.",
             "type":"boolean", "rule":"override", "levels":["server","organization","personal"]},
            {"id":plugin+".days", "title":"History days", "description":"Days of event history.",
             "type":"number", "rule":"limit", "levels":["server","organization","personal"], "perResource":plugin+".collection"},
            {"id":plugin+".tags", "title":"Hidden tags", "description":"Hide events with these tags.",
             "type":"list", "rule":"merge", "levels":["server","organization","personal"],
             "test":{"title":"Check an event", "description":"See whether a tag hides an event from this member.", "inputs":[
                 {"id":"tag","title":"Event tag","maxLength":40}, {"id":"note","title":"Event note","maxLength":40,"optional":True}]}},
            {"id":plugin+".used", "title":"Storage used in bytes", "description":"Bytes in use by this member.",
             "type":"number", "levels":["personal"], "readOnly":True},
            {"id":plugin+".weekends", "title":"Show weekends", "description":"Show weekends in the calendar.",
             "type":"boolean", "levels":["personal"]},
            {"id":plugin+".limits", "title":"Member limits", "description":"Manage member limits in Calendar.",
             "levels":["organization"], "type":"number", "perResource":plugin+".member", "editor":"application", "private":True},
            {"id":plugin+".collections", "title":"Shared collections", "description":"Manage shared collections in Calendar.",
             "levels":["organization"], "type":"list", "referenceType":plugin+".collection", "editor":"application", "private":True},
            {"id":plugin+".note", "title":"Note", "description":"Personal note.",
             "type":"text", "levels":["personal"], "private":True}]
        manifest["registrations"]["routes"][0]["methods"].append("POST")
        # Reading and changing settings are separate permissions on separate routes.
        manifest["registrations"]["routes"].append({**manifest["registrations"]["routes"][0], "id":"settings-write",
            "prefix":settings_path, "methods":["PUT"], "permission":plugin+".write"})
        manifest["permissions"]["definitions"].append({"id":plugin+".write","description":"Change calendar settings"})
        manifest["permissions"]["requests"].append({"id":plugin+".write","optional":False})
        managed = {level:{"revision":0,"values":{}} for level in ("server","organization")}
        managed_replies = {}
        expired_reviews = set()
    personal_path = f"/api/v1/plugins/{plugin}/summary/settings"
    if test_declarations:
        # More than 16 KiB. The ordinary catalog must never carry these payloads.
        manifest["settings"] = [{"id": f"{plugin}.choice-{index}", "title": f"Choice {index}",
            "description": "Public declaration " + "a" * 920, "levels": ["personal"],
            "type": "boolean", "private": index == 0} for index in range(20)]
        def declaration(key, title, kind, rule, **extra):
            return dict(id=plugin+"."+key, title=title, description="Synthetic preference", type=kind,
                        levels=["server","organization","personal"], rule=rule, **extra)
        manifest["settings"].extend([
            declaration("tags","Hidden tags","list","merge"),
            declaration("view","Start view","choice","override",choices=["Day","Week","Month"]),
            declaration("alerts","Notify me","boolean","override"),
            declaration("window","Days shown","number","limit"),
            {"id":plugin+".used", "title":"Storage used in bytes", "description":"Bytes in use by this member.",
             "type":"number", "levels":["personal"], "readOnly":True},
        ])
        route = manifest["registrations"]["routes"][0]
        route["prefix"] += "/summary"
        route["methods"] = ["GET","PUT"]
        with open_settings(folder / "settings.sqlite") as db:
            db.execute("CREATE TABLE personal (organization text, actor text, revision integer, document text, PRIMARY KEY(organization,actor))")
            db.execute("CREATE TABLE responses (organization text, actor text, request text, command text, result text, PRIMARY KEY(organization,actor,request))")
    key = Ed25519PrivateKey.generate()
    def sign(package):
        package["integrity"].pop("signature", None)
        canonical = json.dumps(package, sort_keys=True, separators=(",", ":")).encode()
        package["integrity"]["signature"] = encoded(key.sign(canonical))

    if os.environ.get("FP_TEST_PLUGIN_ADMISSION") == "1":
        source = Path("/admission-oci")
        for blob in (source/"blobs"/"sha256").iterdir():
            copyfile(blob,blobs/blob.name)
        package = json.loads(json.dumps(manifest))
        package["version"] = "1.1.0"
        package["services"][0]["image"]["digest"] = (source/"image").read_text().strip().split("@")[1]
        sign(package)
        Path("/fixture-ready/admission-manifest.json").write_text(json.dumps(package))
        package["version"] = "1.2.0"
        package["services"][0]["image"]["digest"] = "sha256:" + "0"*64
        sign(package)
        Path("/fixture-ready/admission-missing.json").write_text(json.dumps(package))

    def publish(package, generation, frontend, port):
        plugin_id = package["id"]
        permission = plugin_id + ".read"
        sign(package)
        description = folder / f"{plugin_id}.json"
        description.write_text(json.dumps(package))
        approval = folder / f"{plugin_id}-approval.json"
        grants = [permission]
        if test_managed and plugin_id == plugin:
            grants.append(plugin + ".write")
        if test_switch:
            grants = [request["id"] for request in package["permissions"]["requests"]]
        approval.write_text(json.dumps({"grants":grants,"frontend":frontend}))
        candidate = catalog("stage",description,blobs,"amd64")["candidate"]
        catalog("approve",org,candidate,"amd64",generation,approval)
        operation = f"browser-{port}"
        plan = catalog("intent",org,candidate,"amd64",generation + 1,operation)
        fence = catalog("prepare-execution",org,operation,blobs)["fence"]
        artifact = plan["workloads"]["api"]
        fields = ("fp.workload.v1", org, operation, fence, "compose", "api", candidate, artifact)
        principal = "fp.workload." + sha256("\0".join(fields).encode()).hexdigest()
        workload_key = Ed25519PrivateKey.generate()
        workload_public = folder/f"{plugin_id}.pub"
        workload_public.write_bytes(workload_key.public_key().public_bytes(Encoding.PEM,PublicFormat.SubjectPublicKeyInfo))
        admin("identity","first","workload-key","admit","fixture",principal,str(workload_public))
        identity_trust = folder/"trust.json"
        items = json.loads(identity_trust.read_text())
        items[principal] = {"public_key_file":str(workload_public),"scopes":["identity:workload-readiness"]}
        updated = folder/"trust.next"
        updated.write_text(json.dumps(items))
        updated.replace(identity_trust)
        gateway_config = folder/"gateway.json"
        settings = json.loads(gateway_config.read_text())
        settings["workloads"][principal] = {"origin":f"https://localhost:{port}","caFile":"/fixture/ca.crt",
            "clientIdentityFile":str(client_identity),"candidate":candidate,"image":artifact}
        gateway_config.write_text(json.dumps(settings))

        def activate():
            # The test adapter supplies the runtime observation.
            with connect(registry_url) as db:
                db.execute("INSERT INTO registry_execution_observation (organization,request_id,target,state) "
                           "VALUES (%s,%s,'compose','running')", (org,operation))
                public = db.execute("SELECT public_key FROM registry_controller_key WHERE issuer='fixture-activator' "
                                    "AND organization=%s",(org,)).fetchone()[0]
                activated = db.execute("SELECT registry_activate_runtime(%s,%s,%s,'compose','fixture-activator','default',%s,%s)",
                                       (org,operation,fence,public,int(time.time())+5)).fetchone()[0]
                assert activated
        return workload(port, plugin_id, principal, workload_key), activate

    def catalog(*args):
        return json.loads(admin("registry", "third", "catalog", *map(str, args)))

    client_identity = folder/"fixture-client.pem"
    client_identity.write_bytes(Path("/run/fp/tls.crt").read_bytes()+Path("/run/fp/tls.key").read_bytes())
    trust = folder / "publisher.json"
    trust.write_text(json.dumps({manifest["integrity"]["keyId"]:{
        "publisher":manifest["publisher"],"namespace":manifest["publisher"],"status":"active",
        "public_key":encoded(key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw))}}))
    catalog("trust",0,trust)
    catalog("controller-key","admit-activator","fixture-activator",org,"default",str(folder/"shell.pub"))

    def workload(port, plugin_id, principal, workload_key):
        provider_settings = f"/api/v1/plugins/{plugin_id}/settings/"
        stored = {"server":{"revision":1,"values":{plugin_id+".limit":{"max":50}}},
                  "organization":{"revision":0,"values":{}}}
        class Workload(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def settings_actor(self):
                try:
                    scheme, proof = self.headers["Authorization"].split()
                    head, payload, signature = proof.split(".")
                    assert scheme == "Bearer" and not self.headers.get("Cookie")
                    public = load_pem_public_key((folder/"delegate.pub").read_bytes())
                    public.verify(urlsafe_b64decode(signature+"=="),f"{head}.{payload}".encode())
                    claims = json.loads(urlsafe_b64decode(payload+"==="))
                    assert claims["iss"] == "fixture-delegate" and claims["aud"] == "fp.authorization"
                    assert claims["organization_id"] == org and claims["resource_owner"] == plugin_id
                    if test_managed:
                        assert (claims["action"],claims["resource_id"]) == ((plugin+".write","settings-write")
                            if self.command == "PUT" else (plugin+".read","calendar"))
                        assert claims["delegated_by"] == "fixture-shell-session"
                        assert not any(name in self.headers for name in ("Origin","X-FP-Organization","If-Match","Idempotency-Key"))
                    elif test_switch:
                        assert (claims["action"],claims["resource_id"]) == (plugin_id+".configure","settings")
                        assert claims["delegated_by"] == "fixture-shell-session"
                    else:
                        assert claims["action"] == plugin+".read" and claims["resource_id"] == "calendar"
                    assert claims["resource_type"] == "platform.route" and claims["nbf"] <= time.time() < claims["exp"]
                    return str(UUID(claims["sub"]))
                except (AssertionError, AttributeError, KeyError, ValueError, InvalidSignature):
                    self.send_error(403)
                    return None

            def settings_response(self, status, data):
                body = json.dumps(data).encode()
                self.send_response(status)
                self.send_header("Content-Type","application/json")
                self.send_header("Content-Length",str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def provider_settings(self):
                # The mirror's own settings v1 store. The platform keeps no copy.
                if not self.settings_actor():
                    return
                level = self.path.removeprefix(provider_settings)
                assert level in stored
                if self.command == "PUT":
                    change = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                    assert set(change) == {"revision","requestId","values"} and str(UUID(change["requestId"]))
                    if change["revision"] != stored[level]["revision"]:
                        return self.settings_response(409,{"code":"STALE_REVISION"})
                    merged = {**stored[level]["values"], **change["values"]}
                    stored[level] = {"revision":change["revision"]+1,
                                     "values":{name:value for name, value in merged.items() if value is not None}}
                    return self.settings_response(200,stored[level])
                inherited = {"inherited":stored["server"]["values"]} if self.headers.get("X-FP-Include-Inherited") else {}
                self.settings_response(200,{**stored[level],**inherited})

            def managed_settings(self):
                actor = self.settings_actor()
                if not actor:
                    return
                level = self.path.removeprefix(settings_path + "/")
                if self.command == "POST":
                    # The declared test of the hidden tags for one member.
                    _, target, kind, setting = level.split("/")
                    assert (kind, setting) == ("test", plugin+".tags") and str(UUID(target)) != actor
                    data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                    assert set(data) == {"inputs"} and set(data["inputs"]) <= {"tag","note"}
                    tag = data["inputs"]["tag"]
                    if tag == "malformed":
                        return self.settings_response(400,{"message":"hidden-body"})
                    if tag == "unsafe":
                        return self.settings_response(200,{"result":"Hidden.","details":[],"subject":"hidden-body"})
                    hidden = tag == "team"
                    return self.settings_response(200,{
                        "result":"Hidden by Organization settings." if hidden else "Not hidden.",
                        "details":[{"text":"team","source":"organization","since":"2026-12-24T10:00:00Z"}] if hidden else []})
                if level.startswith("diagnosis/"):
                    assert self.command == "GET" and not self.headers.get("X-FP-Include-Inherited")
                    target = str(UUID(level.split("/")[1]))
                    assert target != actor
                    state = Path("/fixture-ready")
                    if (state/"withdraw-during-diagnosis").exists():
                        (state/"revoke-diagnose").touch()
                        for _ in range(150):
                            if (state/"diagnose-revoked").exists():
                                break
                            time.sleep(0.01)
                        assert (state/"diagnose-revoked").exists()
                    note = {"private":True,"set":True}
                    if (state/"unsafe-diagnosis").exists():
                        note["value"] = "hidden-body"
                    return self.settings_response(200,{"values":{
                        plugin+".note":note,
                        plugin+".limits":{"private":True,"set":False},
                        plugin+".collections":{"private":True,"set":True},
                        plugin+".days":{"byResource":{
                            "primary":{"value":7,"max":7,"maxSource":"server","min":None,"minSource":None,"valueSource":"server"},
                            "second":None}},
                        plugin+".used":{"value":128,"source":"personal"},
                        plugin+".weekends":{"value":False,"source":None},
                        plugin+".digest":{"value":False,"source":"personal","locked":False},
                        plugin+".tags":[{"value":"team","source":"organization"}]}})
                current = managed[level]
                include = self.headers.get("X-FP-Include-Inherited")
                if self.command == "GET" and level == "organization" and include == "server":
                    if (Path("/fixture-ready")/"invalid-inheritance").exists():
                        # Deliberately invalid workload response for the disclosure test.
                        self.settings_response(200,{**current,"inherited":{plugin+".note":"foreign-organization"}})
                    elif (Path("/fixture-ready")/"unexpected-origin").exists():
                        self.settings_response(200,{**current,"workspaceOrigin":"https://another.invalid"})
                    elif (Path("/fixture-ready")/"legacy-settings").exists():
                        self.settings_response(200,current)
                    else:
                        self.settings_response(200,{**current,"inherited":managed["server"]["values"]})
                    return
                assert include is None
                if self.command == "PUT":
                    data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                    if data["revision"] == 95:
                        self.settings_response(409,{"code":"STALE_CONFIRMATION"})
                        return
                    if data["revision"] in (96,97):
                        bad = {"code":"DELETION_CONFIRMATION_REQUIRED", "confirmation":"opaque",
                               "members":1, "items":2, "graceDays":7}
                        if data["revision"] == 97:
                            bad["organizations"] = ["foreign-organization"]
                        self.settings_response(409,bad)
                        return
                    if data["revision"] == 98:
                        self.settings_response(200,{"revision":1,"values":{plugin+".note":"foreign-organization"}})
                        return
                    if data["revision"] == 99:
                        self.settings_response(409,{"code":"LIMIT_CONFIRMATION_REQUIRED",
                                                    "confirmation":"opaque","organizations":["foreign-organization"]})
                        return
                    replay = (actor, level, data["requestId"])
                    if replay in managed_replies:
                        command, reply = managed_replies[replay]
                        if command == data:
                            self.settings_response(200,reply)
                        else:
                            self.settings_response(409,{"code":"REQUEST_ID_REUSED"})
                        return
                    if current["revision"] != data["revision"]:
                        self.settings_response(409, {"code":"STALE_REVISION"})
                        return
                    if level == "organization":
                        server_values = managed["server"]["values"]
                        if any(isinstance(server_values.get(k),dict) and server_values[k].get("locked")
                               for k in data["values"]):
                            self.settings_response(400,{})
                            return
                    # Scoped responses from the synthetic settings v1 application.
                    days = plugin+".days"
                    bounds = data["values"].get(days) or {}
                    if level == "organization" and bounds.get("max") == 45:
                        if data.get("confirmation") == "expired-45":
                            expired_reviews.add(actor)
                            self.settings_response(409,{"code":"STALE_CONFIRMATION"})
                            return
                        if data.get("confirmation") != "review-45" or actor not in expired_reviews:
                            fresh = actor in expired_reviews
                            self.settings_response(409,{"code":"DELETION_CONFIRMATION_REQUIRED",
                                                        "confirmation":"review-45" if fresh else "expired-45",
                                                        "members":3,"items":12 if fresh else 11,"graceDays":7})
                            return
                    if level == "server" and bounds.get("max") == 6 and data.get("confirmation") != "review-six":
                        self.settings_response(409,{"code":"DELETION_CONFIRMATION_REQUIRED","confirmation":"review-six",
                                                    "members":1,"items":0,"graceDays":7,"organizations":[org]})
                        return
                    if level == "organization" and bounds.get("min",0) > 365:
                        self.settings_response(409,{"code":"LIMIT_CONFLICT","min":0,"max":365})
                        return
                    if (level == "server" and bounds.get("max") == 7 and
                            managed["organization"]["values"].get(days,{}).get("min",0) > 7 and
                            data.get("confirmation") != "review-seven"):
                        self.settings_response(409,{"code":"LIMIT_CONFIRMATION_REQUIRED",
                                                    "confirmation":"review-seven","organizations":[org]})
                        return
                    current["revision"] += 1
                    for key, value in data["values"].items():
                        if value is None:
                            current["values"].pop(key,None)
                        else:
                            current["values"][key] = value
                    managed_replies[replay] = (data,json.loads(json.dumps(current)))
                self.settings_response(200,current)

            def personal_settings(self):
                # Synthetic settings v1 application. No platform preference storage participates.
                actor = self.settings_actor()
                if not actor:
                    return
                tags, view, alerts, window = (plugin+"."+key for key in ("tags","view","alerts","window"))
                option = plugin+".choice-1"
                with open_settings(folder/"settings.sqlite") as db:
                    db.execute("BEGIN IMMEDIATE")
                    row = db.execute("SELECT revision,document FROM personal WHERE organization=? AND actor=?",(org,actor)).fetchone()
                    revision, values = (row[0],json.loads(row[1])) if row else (0,{tags:["Mine"],view:{"value":"Month"},window:25})
                    if self.command == "GET" and self.path == personal_path+"/effective":
                        result = {
                            tags: [{"value":"Public","source":"server"},{"value":"Shared","source":"organization"}] +
                                [{"value":v,"source":"personal"} for v in values.get(tags,[]) if v not in ("Public","Shared")],
                            view: {"value":"Week","source":"organization","locked":True},
                            alerts: dict(values[alerts],source="personal") if alerts in values else
                                    {"value":False,"source":"server","locked":False},
                            option: {"value":values.get(option, False), "source":"personal" if option in values else None},
                            plugin+".used": {"value":128,"source":"personal"},
                            window: {"value":min(14,values.get(window,7)),"min":1,"max":14,"minSource":"server","maxSource":"organization",
                                     "valueSource":"organization" if values.get(window,7)>14 else "personal" if window in values else None}
                        }
                        self.settings_response(200,dict(values=result))
                        return
                    if self.command == "PUT":
                        command = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                        assert set(command)=={"revision","requestId","values"}
                        request = str(UUID(command["requestId"]))
                        key = org,actor,request
                        serialized = json.dumps(command,sort_keys=True)
                        prior = db.execute("SELECT command,result FROM responses WHERE organization=? AND actor=? AND request=?",key).fetchone()
                        if prior:
                            assert prior[0] == serialized
                            self.settings_response(200,json.loads(prior[1]))
                            return
                        if command["revision"] != revision:
                            self.settings_response(409,{"code":"STALE_REVISION"})
                            return
                        if plugin+".used" in command["values"]:
                            self.settings_response(400,{"code":"INVALID_REQUEST"})
                            return
                        ((setting,value),) = command["values"].items()
                        assert setting in (tags,alerts,window,option)
                        if value is None:
                            values.pop(setting,None)
                        else:
                            values[setting] = value
                        revision += 1
                        db.execute("INSERT OR REPLACE INTO personal VALUES (?,?,?,?)",(org,actor,revision,json.dumps(values)))
                        db.execute("INSERT INTO responses VALUES (?,?,?,?,?)",(*key,serialized,json.dumps(dict(revision=revision,values=values))))
                    db.commit()
                self.settings_response(200,dict(revision=revision,values=values))

            def do_PUT(self):
                if test_managed:
                    return self.managed_settings()
                if test_declarations and self.path == personal_path+"/personal":
                    return self.personal_settings()
                if test_switch and self.path.startswith(provider_settings):
                    return self.provider_settings()
                self.send_error(404)

            def do_GET(self):
                if test_managed and self.path.startswith(settings_path + "/"):
                    return self.managed_settings()
                if test_declarations and self.path in (personal_path+"/personal",personal_path+"/effective"):
                    return self.personal_settings()
                if test_switch and self.path.startswith(provider_settings):
                    return self.provider_settings()
                assert self.path == f"/api/v1/plugins/{plugin_id}/summary"
                assert self.headers.get("Authorization", "").startswith("Bearer ")
                assert self.headers.get("Cookie") is None
                body = json.dumps({"status":"fixture-ready", **({"provider":plugin_id} if test_switch else {})}).encode()
                self.send_response(200)
                self.send_header("Content-Type","application/json")
                self.send_header("Content-Length",str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self):
                if test_managed and self.path.startswith(settings_path + "/diagnosis/"):
                    return self.managed_settings()
                assert self.path == "/.well-known/fp/readiness"
                challenge = json.loads(self.rfile.read(int(self.headers["Content-Length"])))["challenge"]
                now = int(time.time())
                jwt = {"iss":principal,"sub":principal,"aud":"fp.identity","scope":"identity:workload-readiness",
                       "iat":now,"nbf":now,"exp":now+5,"jti":challenge}
                signed = ".".join(encoded(json.dumps(item).encode()) for item in ({"alg":"EdDSA","typ":"JWT"},jwt))
                proof = signed+"."+encoded(workload_key.sign(signed.encode()))
                body = json.dumps({"proof":proof}).encode()
                self.send_response(200)
                self.send_header("Content-Type","application/json")
                self.send_header("Content-Length",str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        listen = "0.0.0.0" if os.environ.get("FP_TEST_WORKSPACE_K3S") == "1" else "127.0.0.1"
        server = ThreadingHTTPServer((listen,port),Workload)
        tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        tls.load_cert_chain("/run/fp/tls.crt","/run/fp/tls.key")
        tls.load_verify_locations(cafile="/fixture/ca.crt")
        tls.verify_mode = ssl.CERT_REQUIRED
        server.socket = tls.wrap_socket(server.socket,server_side=True)
        Thread(target=server.serve_forever,daemon=True).start()

        return server

    servers = []
    generation = 0
    if test_optional or test_navigation or test_actions:
        provider = json.loads(json.dumps(manifest).replace("org.fuzzypeanut.calendar", "org.fuzzypeanut.provider"))
        if test_navigation:
            provider["name"] = "Fixture parent"
            manifest["registrations"]["navigation"] = {"version":"1.0.0","parent":provider["id"]}
        elif test_actions:
            # PRD 0042: the provider contributes one action to the host's point. TEST FIXTURE ONLY.
            provider["name"] = "Fixture provider"
            provider["registrations"]["contributions"] = [{"id":"open-fixture","point":plugin+".event-actions",
                "version":"1.0.0","handler":"open-fixture","label":"Open in fixture provider","order":10,
                "permission":"org.fuzzypeanut.provider.read","context":["email","displayName"]}]
            point = stage(json.dumps({"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object",
                "additionalProperties":False,"properties":{"email":{"type":"string","format":"email","maxLength":254},
                "displayName":{"type":"string","maxLength":200}}}).encode())
            manifest["registrations"]["extensionPoints"] = [{"id":plugin+".event-actions","version":"1.0.0",
                "contract":{"path":"/event-actions.schema.json","digest":point["digest"]}}]
        else:
            provider["category"] = "infrastructure-provider" if test_switch else "shared-capability-service"
            provider.pop("frontend")
        if test_switch:
            declaration = Path("/contracts/fixtures/provider-declaration.json").read_text()
            provider["name"] = "Fixture events"
            provider["providerDeclarations"] = [json.loads(declaration.replace(plugin, provider["id"]))]
            bind(provider)
        provider_server, activate_provider = publish(provider, generation, test_navigation or test_actions, 8451)
        servers.append(provider_server)
        if not test_actions:
            # PRD 0042 activates its provider while the host is open (serve_browser.py, activate-provider).
            activate_provider()
        generation += 1
    if test_switch:
        # A different package. It offers its own capability and claims to implement the first provider's.
        mirror = json.loads(json.dumps(provider).replace(provider["id"], "org.fuzzypeanut.mirror"))
        mirror["name"] = "Fixture mirror"
        mirror["capabilities"]["provided"][0]["version"] = "1.1.0"
        mirror["providerDeclarations"][0]["implements"] = "org.fuzzypeanut.provider.events"
        mirror["providerDeclarations"][0]["unsupportedFeatures"] = ["org.fuzzypeanut.mirror.recurrence"]
        # PRD 0054 P-2: settings v1 at the two administrative levels, on a route with its own permission. Nothing about
        # the second field is protected: a secret belongs in secretRefs.
        configure = "org.fuzzypeanut.mirror.configure"
        mirror["settings"] = [
            {"id":"org.fuzzypeanut.mirror.limit", "title":"Event limit", "description":"Events per answer.",
             "type":"number", "rule":"limit", "levels":["server","organization"]},
            {"id":"org.fuzzypeanut.mirror.access-token", "title":"Access token", "description":"An ordinary text.",
             "type":"text", "levels":["organization"]}]
        mirror["registrations"]["routes"].append({**mirror["registrations"]["routes"][0], "id":"settings",
            "prefix":"/api/v1/plugins/org.fuzzypeanut.mirror/settings", "permission":configure, "methods":["GET","PUT"]})
        mirror["permissions"]["definitions"].append({"id":configure, "description":"Configure the mirror"})
        mirror["permissions"]["requests"].append({"id":configure, "optional":False})
        mirror_server, activate_mirror = publish(mirror, generation, False, 8453)
        servers.append(mirror_server)
        activate_mirror()
        generation += 1
    if test_optional:
        manifest["capabilities"]["consumed"] = [
            {"id":"org.fuzzypeanut.provider.events","range":">=1.0.0 <2.0.0","optional":True,
             "contract":provider["capabilities"]["provided"][0]["contract"]}
        ]

    if test_switch:
        # PRD 0103. An application that offers an interface of the platform, without a provider declaration.
        interface = next(item for item in json.loads(Path("/contracts/services/interfaces.json").read_text())["interfaces"]
                         if item["id"] == "fp.ai.text-generation")
        release = interface["versions"][0]
        text = {"path":"/text-generation.openapi.json", "digest":release["digest"]}
        assert stage((Path("/contracts/services")/release["contract"]).read_bytes())["digest"] == release["digest"]
        manifest["capabilities"]["consumed"].append({"id":interface["id"], "range":">=1.0.0 <2.0.0", "optional":True,
                                                     "contract":text, "providers":"one"})

    server, activate = publish(manifest, generation, True, 8448)
    servers.append(server)
    generation += 1
    if test_switch:
        assistant = json.loads(json.dumps(mirror).replace("org.fuzzypeanut.mirror", "org.fuzzypeanut.assistant"))
        del assistant["providerDeclarations"]
        assistant.update(name="Fixture assistant", category="application",
                         frontend=json.loads(json.dumps(manifest["frontend"]).replace(plugin, "org.fuzzypeanut.assistant")))
        assistant["capabilities"]["provided"] = [{"id":"org.fuzzypeanut.assistant.text", "version":release["version"],
            "interface":interface["id"], "route":assistant["registrations"]["routes"][0]["id"], "contract":text}]
        # The test installs it while the page is open (serve_browser.py, install-assistant).
        assistant_server, activate_provider = publish(assistant, generation, True, 8454)
        servers.append(assistant_server)
        generation += 1

    def disable_optional():
        nonlocal generation
        catalog("revoke-approval",org,"org.fuzzypeanut.provider",generation)
        generation += 1

    def disable():
        catalog("revoke-approval",org,plugin,generation)

    return servers, activate, disable, disable_optional, activate_provider if test_actions or test_switch else None
