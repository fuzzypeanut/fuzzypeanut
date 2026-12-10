"""Use a disposable real Authorization service and PostgreSQL with synthetic actor proofs."""
import base64
import json
from pathlib import Path
import ssl
import subprocess
import sys
import time
from urllib.parse import urlencode
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from uuid import uuid4

root = Path("/fixture")
action = "org.example.contacts.personal"
actor = "bffffa2f-48e8-4113-9d7c-d0c24c34b64e"
other = "46de3c9a-04d8-41ce-a54e-dde67e4dcbac"
url = "https://client:8080/api/v1/plugins/org.example.contacts/contacts"

def resource(org):
    return dict(organizationId=org, owner="org.example.contacts", type="platform.route", id="personal",
                capabilityVersion="1.0.0")

def write(name, value):
    (root/name).write_text(value if isinstance(value, str) else json.dumps(value))

def run(*args):
    return subprocess.check_output(args, cwd=root)

def prepare():
    for service, position in (("authorization","first"), ("contacts","second")):
        for role in ("migration", "runtime"):
            password = (root/f"{position}-{role}").read_text().strip()
            write(f"{service}-{role}", f"postgresql://fp_{service}_{role}:{password}@postgres/fp_{service}?sslrootcert=/fixture/ca.crt")
    run("openssl", "genpkey", "-algorithm", "ED25519", "-out", "issuer.pem")
    run("openssl", "pkey", "-in", "issuer.pem", "-pubout", "-out", "issuer.pub")
    run("openssl", "genpkey", "-algorithm", "ED25519", "-outform", "DER", "-out", "readiness.pk8")
    write("trust", {"fixture-issuer": {"public_key_file":"/run/fp/issuer.pub","scopes":["authorization:check"]}})
    write("ceiling", {"allow":[action]})
    # The same actor has the same route permission in both organizations.
    for org in ("org-first", "org-second"):
        write(f"policy-{org}", dict(organization={"allow":[action]}, groups={},
            members={who:{"scopes":{"allow":[action]}} for who in (actor, other)},
            entitlements=[dict(actorId=who, action=action, effect="allow", resource=resource(org)) for who in (actor, other)]))
    write("gateway-ca.crt", (root/"ca.crt").read_text())
    write("application.json", dict(databaseUrl=(root/"contacts-runtime").read_text(),
            authorizationOrigin="https://fp-client:8443", workloadIdentity="fp.workload."+"0"*64))
    return

def encoded(value):
    return base64.urlsafe_b64encode(value).decode().rstrip("=")

def token(org, who, **extra):
    now = int(time.time())
    header = encoded(b'{"alg":"EdDSA","typ":"JWT"}')
    claims = encoded(json.dumps(dict(iss="fixture-issuer", aud="fp.authorization", sub=who, scope="authorization:check",
        iat=now, nbf=now, exp=now+5, jti=str(uuid4()), organization_id=org, action=action,
        resource_owner="org.example.contacts",resource_type="platform.route",resource_id="personal",
        capability_version="1.0.0", **extra)).encode())
    payload = f"{header}.{claims}"
    from tempfile import NamedTemporaryFile
    with NamedTemporaryFile(dir=root) as message:
        message.write(payload.encode())
        message.flush()
        signed = run("openssl","pkeyutl","-sign","-rawin","-inkey","issuer.pem","-in",message.name)
    return payload + "." + encoded(signed)

def request(method="GET", id=None, fields=None, revision=None, key=None, org="org-first", who=actor, expected=200, params=None, path="contacts", bearer=None, started=None):
    tls = ssl.create_default_context(cafile=root/"ca.crt")
    tls.load_cert_chain(root/"tls.crt",root/"tls.key")
    headers = {"Authorization":"Bearer "+(bearer or token(org, who)),"Content-Type":"application/json"}
    if method != "GET":
        headers["Idempotency-Key"] = key or str(uuid4())
    if revision:
        headers["If-Match"] = f'"{revision}"'
    query = dict(params or {})
    if id: query["id"] = id
    target = url.rsplit("/",1)[0] + "/" + path + ("?"+urlencode(query) if query else "")
    if started is not None:
        started.append(time.monotonic())
    try:
        answer = urlopen(Request(target, method=method, headers=headers,
                                 data=json.dumps(fields).encode() if fields else None), context=tls, timeout=5)
    except HTTPError as error:
        answer = error
    with answer:
        assert answer.status == expected, (method, answer.status, expected)
        return json.load(answer)

def wait_for_contacts():
    for _ in range(30):
        try:
            return request()
        except (URLError, AssertionError):
            time.sleep(1)
    raise AssertionError("Contacts did not become ready")

def test():
    assert wait_for_contacts()["items"] == []
    fields = dict(name="Sample Person",email="sample@example.invalid",telephone="+1 555 0100")
    profile = dict(givenName="Sample", familyName="Person", organization="Fixture Cooperative",
        title="Researcher", notes="First line\nSecond line",
        emails=[dict(label="work",value="extra@example.invalid")],
        phones=[dict(label="mobile",value="+1 555 0109")],
        addresses=[dict(label="home",value="10 Fixture Road\nSample City")],
        photo=base64.b64encode(bytes([15,30,60])*(128*128)).decode())
    request("POST", fields={**fields,"profile":{**profile,"emails":[{"label":"invalid","value":"x@example.invalid"}]}}, expected=400)
    request("POST", fields={**fields,"profile":{**profile,"photo":"AAAA"}}, expected=400)
    key = str(uuid4())
    created = request("POST", fields={**fields,"profile":profile}, key=key, expected=201)
    id = created["id"]
    assert request("POST", fields={**fields,"profile":profile}, key=key, expected=201) == created
    request("POST", fields={**fields,"name":"Changed replay"}, key=key, expected=409)
    assert request(id=id)["email"] == fields["email"]
    assert request(id=id)["profile"] == profile
    assert [row["id"] for row in request(params={"q":"extra@example.invalid"})["items"]] == [id]
    assert [row["id"] for row in request(params={"q":"Fixture Cooperative"})["items"]] == [id]
    assert request(params={"q":"Fixture Cooperative"}, org="org-second")["items"] == []
    assert request(org="org-second")["items"] == []
    request(id=id, org="org-second", expected=404)
    request(id=id, who=other, expected=404)
    request("PUT", id, fields, 1, org="org-second", expected=404)
    request("DELETE", id, revision=1, who=other, expected=404)
    edited = request("PUT", id, {**fields,"telephone":"+1 555 0101"}, 1)
    assert edited["revision"] == 2
    assert request(id=id)["profile"] == profile
    request("PUT", id, fields, 1, expected=412)
    request("DELETE", id, revision=2)
    request(id=id, expected=404)
    replacement = request("POST", fields=fields, expected=201)
    write("persistent-id", replacement["id"])
    print("PASS Contacts CRUD, exact retry, altered retry, optimistic concurrency and tenant and actor isolation")

def browsing():
    query = {"q":"synthetic person", "sort":"name"}
    first = request(params=query)
    assert len(first["items"]) == 50 and first["nextCursor"]
    cursor = first["nextCursor"]
    second = request(params={**query,"cursor":cursor})
    assert first["items"][-1]["name"] < second["items"][0]["name"]
    assert len({row["id"] for row in first["items"] + second["items"]}) == 100
    request(params={**query,"cursor":cursor}, who=other, expected=400)
    request(params={**query,"cursor":cursor}, org="org-second", expected=400)
    request(params={**query,"cursor":cursor,"sort":"name-desc"}, expected=400)
    request(params={"q":"other","cursor":cursor}, expected=400)
    assert request(params={"q":"%_"})["items"] == []
    assert [row["email"] for row in request(params={"q":"member25000@example.invalid"})["items"]] == ["member25000@example.invalid"]
    assert [row["telephone"] for row in request(params={"q":"55025000"})["items"]] == ["55025000"]
    recent = request(params={**query,"sort":"recent"})
    assert len(recent["items"]) == 50 and recent["nextCursor"]
    recent_next = request(params={**query,"sort":"recent","cursor":recent["nextCursor"]})
    assert not {r["id"] for r in recent["items"]} & {r["id"] for r in recent_next["items"]}
    reverse = request(params={**query,"sort":"name-desc"})
    assert reverse["items"][0]["name"] == "Synthetic Person 25000"

    from concurrent.futures import ThreadPoolExecutor
    from http.client import HTTPSConnection
    from threading import Barrier
    contacts_tls = ssl.create_default_context(cafile=root/"ca.crt")
    contacts_tls.load_cert_chain(root/"tls.crt", root/"tls.key")
    authority_tls = ssl.create_default_context(cafile=root/"ca.crt")
    rounds, width = 5, 8
    barrier = Barrier(width)

    def timed(host, port, context, method, path, headers, body=None):
        # One fresh connection per request: TCP and TLS setup, then the server's full response.
        started = time.monotonic()
        connection = HTTPSConnection(host, port, context=context, timeout=5)
        connection.connect()
        connected = time.monotonic()
        connection.request(method, path, body=body, headers=headers)
        response = connection.getresponse()
        data = response.read()
        finished = time.monotonic()
        connection.close()
        assert response.status == 200, (path, response.status, data[:200])
        return (finished - started) * 1000, (connected - started) * 1000, (finished - connected) * 1000, data

    def probe(index):
        # Sign the synthetic proof (an openssl subprocess) and wait for the whole round before timing,
        # so no signing runs inside any timed interval and every round is exactly eight concurrent requests.
        query = {"q":"member25000@example.invalid"} if index % 2 else {"sort":"name-desc"}
        proof = token("org-first", actor)
        barrier.wait()
        total, setup, server, data = timed("client", 8080, contacts_tls, "GET",
            "/api/v1/plugins/org.example.contacts/contacts?" + urlencode(query), {"Authorization":"Bearer " + proof})
        assert json.loads(data)["items"]
        return total, setup, server

    def authority(index):
        proof = token("org-first", actor)
        body = json.dumps(dict(organizationId="org-first", action=action, resource=resource("org-first"))).encode()
        barrier.wait()
        return timed("fp-client", 8443, authority_tls, "POST", "/api/v1/authorization/check", body=body,
                     headers={"Authorization":"Bearer " + proof, "Content-Type":"application/json"})[:3]

    def percentile(values, index):
        return sorted(values)[index]

    with ThreadPoolExecutor(max_workers=width) as pool:
        samples = list(pool.map(probe, range(rounds * width)))
        checks = list(pool.map(authority, range(rounds * width)))
    timings = sorted(total for total, _, _ in samples)
    p95 = 37
    print(f"MEASURE Contacts 25,000 records, 40 mixed requests, 8 concurrent, p95 {timings[p95]:.1f} ms, max {timings[-1]:.1f} ms; "
          f"p95 TCP+TLS {percentile([s for _, s, _ in samples], p95):.1f} ms, "
          f"p95 response {percentile([r for _, _, r in samples], p95):.1f} ms; "
          f"direct Authorization check p95 {percentile([t for t, _, _ in checks], p95):.1f} ms "
          f"(response {percentile([r for _, _, r in checks], p95):.1f} ms)")
    assert timings[p95] < 2000 and timings[-1] < 4000
    print("PASS Contacts search, both sorting directions, bounded keyset pages and cursor scope")

def books():
    data = dict(name="Fixture team book",access="private")
    key = str(uuid4())
    book = request("POST",fields=data,key=key,path="books",expected=201)
    assert request("POST",fields=data,key=key,path="books",expected=201) == book
    id = book["id"]
    scope = {"book":id}
    assert request(path="books",who=other)["items"] == []
    request(params=scope,who=other,expected=404)
    request(params=scope,org="org-second",expected=404)
    fields = dict(name="Shared Fixture",email="shared@example.invalid",telephone="")
    contact = request("POST",fields=fields,params=scope,expected=201)
    request(id=contact["id"],expected=404)
    request("PUT",id,{"name":data["name"],"access":"view"},revision=1,path="books")
    assert not request(path="books",who=other)["items"][0]["owned"]
    assert request(id=contact["id"],params=scope,who=other)["name"] == fields["name"]
    request("POST",fields=fields,params=scope,who=other,expected=403)
    request("PUT",id,data,revision=2,path="books",who=other,expected=404)
    request("PUT",id,{"name":data["name"],"access":"edit"},revision=2,path="books")
    request("PUT",contact["id"],{**fields,"name":"Shared Edited"},revision=1,params=scope,who=other)
    assert request(id=contact["id"],params=scope)["name"] == "Shared Edited"
    request("PUT",id,data,revision=1,path="books",expected=412)
    request("PUT",id,data,revision=3,path="books")
    request(id=contact["id"],params=scope,who=other,expected=404)
    assert request(path="books",who=other)["items"] == []
    print("PASS private and shared address books, reader/editor permissions, immediate withdrawal and tenant isolation")

def bulk():
    fields = dict(name="Bulk member",email="",telephone="",groups=["Work team"],labels=["Callback"])
    member = request("POST", fields={**fields, "groups":["Work team","Outreach"]}, expected=201)
    assert "Outreach" in request(path="categories", params={"kind":"group","q":"reach"})["items"]
    assert "Outreach" not in request(path="categories", params={"kind":"group","q":"reach"}, who=other)["items"]
    assert "Outreach" not in request(path="categories", params={"kind":"group","q":"reach"}, org="org-second")["items"]
    matching = request(params={"groups":"Work team,Outreach","labels":"Callback"})
    assert [contact["id"] for contact in matching["items"]] == [member["id"]]
    request(params={"group":"Work team","groups":"Outreach"}, expected=400)
    request("DELETE", id=member["id"], revision=member["revision"])
    first = request("POST",fields=fields,expected=201)
    second = request("POST",fields={**fields,"name":"Bulk second"},expected=201)
    payload = {"selection":[first,second],"operation":{"action":"addLabel","name":"Follow-up"}}
    request("POST",fields=payload,path="bulk",who=other,expected=404)
    request("POST",fields={**payload,"selection":[first,{**second,"revision":2}]},path="bulk",expected=412)
    assert request(id=first["id"])["labels"] == ["Callback"]
    key = str(uuid4())
    assert request("POST",fields=payload,path="bulk",key=key) == {"affected":2}
    assert request("POST",fields={**payload,"selection":[second,first]},path="bulk",key=key) == {"affected":2}
    request("POST",fields={**payload,"operation":{"action":"delete"}},path="bulk",key=key,expected=409)
    result = request(params={"group":"Work team","label":"Follow-up"})
    assert {row["id"] for row in result["items"]} == {first["id"],second["id"]}
    assert request(params={"group":"Work team"},org="org-second")["items"] == []
    new_rows = [{"id":row["id"],"revision":row["revision"]} for row in result["items"]]
    assert request("POST",fields={"selection":new_rows,"operation":{"action":"delete"}},path="bulk") == {"affected":2}
    print("PASS group and label filtering, atomic stale-revision denial, bulk replay and deletion")

def exchange():
    params = {"format":"csv"}
    text = "name,email,telephone,notes\r\nCSV Fixture,csv@example.invalid,+1 555 0142,Call next week\r\n"
    preview = request("POST",fields={"text":text},path="import",params=params)
    assert preview["count"] == 1 and not preview["possibleDuplicates"]
    key = str(uuid4())
    confirm = {"text":text,"confirmation":preview["confirmation"]}
    request("POST",fields=confirm,path="import",params=params,who=other,key=key,expected=409)
    assert request("POST",fields=confirm,path="import",params=params,key=key) == {"affected":1}
    assert request("POST",fields=confirm,path="import",params=params,key=key) == {"affected":1}
    assert request("POST",fields={"text":text},path="import",params=params)["possibleDuplicates"] == ["CSV Fixture"]
    assert request(params={"q":"csv@example.invalid"})["items"][0]["telephone"] == "+1 555 0142"
    args = {"format":"vcard"}
    card = "BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Card Fixture\r\nN:Fixture;Card;;;\r\nEMAIL;TYPE=WORK:card@example.invalid\r\nEND:VCARD\r\n"
    preview = request("POST",fields={"text":card},path="import",params=args)
    assert request("POST",fields={"text":card,"confirmation":preview["confirmation"]},path="import",params=args) == {"affected":1}
    request("POST",fields={"text":"invalid input"},path="import",params=args,expected=400)
    books = request("POST",fields={"name":"Exchange fixture","access":"private"},path="books",expected=201)
    target = {"format":"vcard","book":books["id"]}
    request(path="export",params=target,who=other,expected=404)
    name = request("POST",fields={"name":"Export Fixture","email":"export@example.invalid","telephone":"+1 555 0143"},params={"book":books["id"]},expected=201)
    exported = request(path="export",params=target)
    assert exported["next"] is None and "FN:Export Fixture" in exported["text"]
    assert "CSV Fixture" not in exported["text"]
    csv = request(path="export",params={**target,"format":"csv"})
    assert "'+1 555 0143" in csv["text"]
    assert request("POST",fields={"text":csv["text"]},path="import",params={**target,"format":"csv"})["count"] == 1
    print("PASS CSV and vCard preview, scoped confirmation, idempotency, export safety and cross-book denial")

def merge():
    base = dict(name="Duplicate Fixture",email="duplicate@example.invalid",telephone="+1 555 0150",labels=["First"])
    first = request("POST",fields=base,expected=201)
    other_fields = {**base,"telephone":"+1 555 0151","labels":["Second"],"profile":{"notes":"Additional notes"}}
    second = request("POST",fields=other_fields,expected=201)
    candidates = request(path="duplicates")["pairs"]
    assert any({row["id"] for row in pair} == {first["id"],second["id"]} for pair in candidates)
    assert request(path="duplicates",who=other)["pairs"] == []
    choice = dict(survivor=first["id"],survivorRevision=1,duplicate=second["id"],duplicateRevision=1,
        takeFromDuplicate=["telephone","profile"])
    request("POST",fields=choice,path="merge",org="org-second",expected=404)
    request("POST",fields={**choice,"duplicateRevision":2},path="merge",expected=412)
    key = str(uuid4())
    result = request("POST",fields=choice,path="merge",key=key)
    assert result == {"id":first["id"],"revision":2}
    assert request("POST",fields=choice,path="merge",key=key) == result
    request("POST",fields={**choice,"takeFromDuplicate":[]},path="merge",key=key,expected=409)
    historical = request(id=second["id"])
    assert historical["id"] == first["id"] and historical["telephone"] == other_fields["telephone"]
    assert set(historical["labels"]) == {"First","Second"} and historical["profile"]["notes"] == "Additional notes"
    request(id=second["id"],who=other,expected=404)
    assert not any(second["id"] in [row["id"] for row in pair] for pair in request(path="duplicates")["pairs"])
    print("PASS duplicate discovery, field choices, atomic merge, stable history and isolation")

def suggestions():
    item = request("POST",fields=dict(name="Recipient Fixture",email="personal@example.invalid",telephone="",
        profile={"notes":"Private metadata","emails":[{"label":"work","value":"recipient-work@example.invalid"}]}),expected=201)
    assert request(path="suggestions",params={"q":"recipient-work"})["items"] == [
        {"contactId":item["id"],"name":"Recipient Fixture","email":"recipient-work@example.invalid"}]
    assert request(path="suggestions",params={"q":"recipient"},who=other)["items"] == []
    assert request(path="suggestions",params={"q":"recipient"},org="org-second")["items"] == []
    request(path="suggestions",params={"q":"r"},expected=400)
    book = request("POST",fields={"name":"Recipient share","access":"view"},path="books",expected=201)
    scope = {"book":book["id"]}
    request("POST",fields={"name":"Shared recipient","email":"shared-recipient@example.invalid","telephone":""},
            params=scope,expected=201)
    assert len(request(path="suggestions",params={**scope,"q":"receiver"},who=other)["items"]) == 0
    assert len(request(path="suggestions",params={**scope,"q":"recipient"},who=other)["items"]) == 1
    request("PUT",id=book["id"],fields={"name":"Recipient share","access":"private"},revision=1,path="books")
    request(path="suggestions",params={**scope,"q":"recipient"},who=other,expected=404)
    print("PASS recipient suggestion data minimization, scope denial and sharing revocation")

def guided_import():
    book = request("POST", fields={"name":"Migration fixture","access":"private"}, path="books", expected=201)
    csv_scope = {"book":book["id"],"format":"csv"}
    incoming = {"text":'First Name,Last Name,E-mail Address\nAda,Example,ada@example.invalid\n'}
    inspected = request("POST", path="import", params=csv_scope, fields={**incoming,"inspect":True})
    assert inspected["columns"] == ["First Name","Last Name","E-mail Address"]
    mapping = {"given_name":0,"family_name":1,"email":2}
    mapped = {**incoming,"mapping":mapping,"skip_duplicates":True}
    preview = request("POST", path="import", params=csv_scope, fields=mapped)
    assert preview["rows"][0]["name"] == "Ada Example"
    request("POST", path="import", params=csv_scope, fields=mapped, org="org-second", expected=404)
    confirmed = {**mapped,"confirmation":preview["confirmation"]}
    request("POST", path="import", params=csv_scope, fields={**confirmed,"skip_duplicates":False}, expected=409)
    assert request("POST", path="import", params=csv_scope, fields=confirmed)["affected"] == 1
    repeated = request("POST", path="import", params=csv_scope, fields=mapped)
    assert repeated["possibleDuplicates"] == ["Ada Example"]
    assert request("POST", path="import", params=csv_scope, fields={**mapped,"confirmation":repeated["confirmation"]})["affected"] == 0
    vc_scope = {**csv_scope,"format":"vcard"}
    vcard = "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:portable-source-id\r\nFN:Portable Source\r\nEND:VCARD\r\n"

    def add_vcard(text):
        preview = request("POST", path="import", params=vc_scope, fields={"text":text})
        result = request("POST", path="import", params=vc_scope, fields={"text":text,"confirmation":preview["confirmation"]})
        return preview, result

    assert add_vcard(vcard)[1]["affected"] == 1
    repeated, result = add_vcard(vcard.replace("Portable Source","Renamed Source"))
    assert repeated["knownSources"] == 1 and result["affected"] == 0
    assert "UID:portable-source-id\r\n" in request(path="export",params=vc_scope)["text"]
    print("PASS guided CSV mapping, destination isolation, skip policy, and retained vCard source UID")


def gallery():
    primary = base64.b64encode(bytes([21,48,93])*128*128).decode()
    extra = base64.b64encode(bytes([128,93,27])*128*128).decode()
    fields = dict(name="Photo fixture", email="", telephone="", profile={"photo":primary})
    first = request("POST", fields=fields, expected=201)
    assert request(id=first["id"])["profile"]["photo"] == primary
    assert request(id=first["id"])["gallery"] is None
    content = {"primaryCaption":"Contact portrait", "additional":[{"pixels":extra,"caption":"At work"}]}
    updated = request("PUT", id=first["id"], revision=first["revision"], fields={**fields,"gallery":content})
    saved = request(id=first["id"])
    assert saved["profile"]["photo"] == primary and saved["gallery"] == content
    request("PUT", id=first["id"], revision=updated["revision"],
            fields={**fields,"gallery":{**content,"additional":[{"pixels":"bad","caption":""}]}}, expected=400)
    request(id=first["id"], who=other, expected=404)
    assert "gallery" not in request(params={"q":"Photo fixture"})["items"][0]
    book = request(path="export", params={"format":"vcard"})["text"]
    card = next(card for card in book.split("END:VCARD") if "FN:Photo fixture\r\n" in card)
    photos = [line for line in card.replace("\r\n ", "").splitlines() if line.startswith("PHOTO;")]
    assert len(photos) == 1 and base64.b64decode(photos[0].split(":",1)[1]).startswith(b"\x89PNG\r\n\x1a\n")
    request("DELETE", id=first["id"], revision=updated["revision"])
    print("PASS legacy primary photo, gallery storage and validation, scoped reads and single-image vCard export")


def carddav():
    from xml.etree import ElementTree as ET
    tls = ssl.create_default_context(cafile=root/"ca.crt")
    tls.load_cert_chain(root/"tls.crt",root/"tls.key")
    book = "books/personal/"
    public_book = "/dav/carddav/" + book

    def dav(method, path, data=None, expected=207, who=actor, books=("personal",), **headers):
        headers["Authorization"] = "Bearer " + token("org-first", who,
            device_protocol="carddav", device_books=books)
        suffix = path if path == "/contacts" else "/dav/" + path
        try:
            response = urlopen(Request(url.rsplit("/",1)[0] + suffix, method=method,
                data=data.encode() if data is not None else None, headers=headers), context=tls)
        except HTTPError as error:
            response = error
        with response:
            assert response.code == expected, (method, response.code, expected, response.read())
            return response.headers, response.read()

    assert public_book.encode() in dav("PROPFIND", "books/", Depth="1")[1]
    principal = ET.fromstring(dav("PROPFIND", "principal/", Depth="0")[1])
    assert principal.find(".//{DAV:}resourcetype/{DAV:}principal") is not None
    assert principal.findtext(".//{DAV:}principal-URL/{DAV:}href") == "/dav/carddav/principal/"
    shared = request("POST", fields={"name":"DAV sharing probe","access":"view"}, path="books", expected=201)
    shared_path = f"books/{shared['id']}/"
    def can_write(who):
        _, body = dav("PROPFIND", shared_path, who=who, books=[shared["id"]], Depth="0")
        return ET.fromstring(body).find(".//{DAV:}current-user-privilege-set/{DAV:}privilege/{DAV:}write-content") is not None
    assert can_write(actor) and not can_write(other)
    dav("PUT", shared_path+"denied.vcf", expected=403, who=other, books=[shared["id"]])
    dav("GET", "/contacts", expected=401)
    dav("PROPFIND", "books/" + str(uuid4()) + "/", expected=404)
    dav("REPORT", book, '<!DOCTYPE x [<!ENTITY a SYSTEM "file:///etc/passwd">]><x>&a;</x>', expected=400)
    query = '<sync-collection xmlns="DAV:"><sync-token>{}</sync-token><sync-level>1</sync-level><prop><getetag/></prop></sync-collection>'
    _, before = dav("REPORT", book, query.format(""))
    assert b"507 Insufficient Storage" in before
    limited = query.replace("<prop>", "<limit><nresults>2</nresults></limit><prop>")
    def sync_page(cursor):
        _, body = dav("REPORT", book, limited.format(cursor))
        page = ET.fromstring(body)
        matches = [reply.findtext("{DAV:}href") for reply in page.findall("{DAV:}response")
                   if reply.find("{DAV:}propstat") is not None]
        assert len(matches) == 2
        assert page.find(".//{DAV:}number-of-matches-within-limits") is not None
        return page.findtext("{DAV:}sync-token"), set(matches)
    cursor, first = sync_page("")
    next_cursor, second = sync_page(cursor)
    assert cursor != next_cursor and first.isdisjoint(second)
    dav("REPORT", book, limited.replace(">2<", ">0<").format(""), expected=400)
    _, properties = dav("PROPFIND", book, Depth="0")
    token_before = ET.fromstring(properties).findtext(".//{DAV:}sync-token")
    file = f"{uuid4()}.vcf"
    card = "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:fixture-sync-uid\r\nFN:Fixture Sync\r\nN:Sync;Fixture;;;\r\nEND:VCARD\r\n"
    head, _ = dav("PUT", book + file, card, expected=201, **{"If-None-Match":"*"})
    tag = head["ETag"]
    assert b"UID:fixture-sync-uid" in dav("GET", book + file, expected=200)[1]
    dav("GET", book + file, expected=304, **{"If-None-Match":tag})
    dav("PUT", book + file, card, expected=412, **{"If-Match":'"stale"'})
    dav("PUT", book + file, card.replace("Fixture Sync", "Fixture Edited"), expected=204, **{"If-Match":tag})
    _, changed = dav("REPORT", book, query.format(token_before))
    tree = ET.fromstring(changed)
    assert [r.findtext("{DAV:}href") for r in tree.findall("{DAV:}response")] == [public_book + file]
    multiget = ('<C:addressbook-multiget xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav">'
                '<prop><getetag/><C:address-data/></prop><href>{}</href><href>{}</href></C:addressbook-multiget>')
    _, requested = dav("REPORT", book, multiget.format(public_book+file,public_book+"missing.vcf"))
    assert b"Fixture Edited" in requested and b"404 Not Found" in requested
    head, _ = dav("HEAD", book + file, expected=200)
    dav("DELETE", book + file, expected=204, **{"If-Match":head["ETag"]})
    _, removed = dav("REPORT", book, query.format(tree.findtext("{DAV:}sync-token")))
    assert public_book.encode() + file.encode() in removed and b"404 Not Found" in removed
    replacement, _ = dav("PUT", book + file, card, expected=201, **{"If-None-Match":"*"})
    assert replacement["ETag"] != tag
    dav("PUT", book + file, card, expected=412, **{"If-Match":tag})
    dav("DELETE", book + file, expected=204, **{"If-Match":replacement["ETag"]})
    print("PASS CardDAV scoped discovery, XML rejection, conditional writes, incremental updates and deletion tombstones")


if sys.argv[1] == "prepare":
    prepare()
elif sys.argv[1] == "crud":
    test()
elif sys.argv[1] == "browsing":
    browsing()
elif sys.argv[1] == "books":
    books()
elif sys.argv[1] == "bulk":
    bulk()
elif sys.argv[1] == "exchange":
    exchange()
elif sys.argv[1] == "merge":
    merge()
elif sys.argv[1] == "suggestions":
    suggestions()
elif sys.argv[1] == "carddav":
    carddav()
elif sys.argv[1] == "gallery":
    gallery()
elif sys.argv[1] == "guided_import":
    guided_import()
else:
    assert wait_for_contacts()["items"][0]["id"] == (root/"persistent-id").read_text()
    print("PASS Contacts persisted after replacement of its in-memory runtime state")
