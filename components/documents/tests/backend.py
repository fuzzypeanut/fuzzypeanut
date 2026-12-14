"""Use a disposable real Authorization service and PostgreSQL with synthetic actor proofs."""
import base64
import json
import os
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
action = "org.fuzzypeanut.documents.personal"
workload = "fp.workload." + "0" * 64
actor = "bffffa2f-48e8-4113-9d7c-d0c24c34b64e"
other = "46de3c9a-04d8-41ce-a54e-dde67e4dcbac"
url = "https://client:8080/api/v1/plugins/org.fuzzypeanut.documents/documents"

def resource(org):
    return dict(organizationId=org, owner="org.fuzzypeanut.documents", type="platform.route", id="personal",
                capabilityVersion="1.0.0")

def write(name, value):
    (root/name).write_text(value if isinstance(value, str) else json.dumps(value))

def run(*args):
    return subprocess.check_output(args, cwd=root)

# The application's roles are named as the deployment controller names a plugin's: <database>_m and <database>_r.
def role_name(service, role):
    return {"migration": "m", "runtime": "r"}[role] if service == "documents" else role


def prepare():
    for service, position in (("authorization","first"), ("documents","second")):
        for role in ("migration", "runtime"):
            password = (root/f"{position}-{role}").read_text().strip()
            write(f"{service}-{role}", f"postgresql://fp_{service}_{role_name(service, role)}:{password}@postgres/fp_{service}?sslrootcert=/fixture/ca.crt")
    run("openssl", "genpkey", "-algorithm", "ED25519", "-out", "issuer.pem")
    run("openssl", "pkey", "-in", "issuer.pem", "-pubout", "-out", "issuer.pub")
    run("openssl", "genpkey", "-algorithm", "ED25519", "-outform", "DER", "-out", "readiness.pk8")
    run("openssl", "pkey", "-inform", "DER", "-in", "readiness.pk8", "-pubout", "-out", "readiness.pub")
    run("openssl", "genpkey", "-algorithm", "ED25519", "-out", "sharing-identity.key")
    (root/"sharing-cursor.key").write_bytes(os.urandom(32))
    write("identity-names.json", {actor: "Document owner", other: "Document recipient"})
    write("trust", {"fixture-issuer": {"public_key_file":"/run/fp/issuer.pub","scopes":["authorization:check"]},
                   workload: {"public_key_file":"/run/fp/readiness.pub","scopes":["authorization:sharing-directory"]}})
    write("sharing-admission.json", [dict(issuer=workload, route=resource(org), action=action,
                                        resourceType="document", groupIds=[]) for org in ("org-first","org-second")])
    write("ceiling", {"allow":[action]})
    # The same actor has the same route permission in both organizations.
    for org in ("org-first", "org-second"):
        write(f"policy-{org}", dict(organization={"allow":[action]}, groups={},
            members={who:{"scopes":{"allow":[action]}} for who in (actor, other)},
            sharing_directory={"visibleAccounts":[actor, other]},
            entitlements=[dict(actorId=who, action=action, effect="allow", resource=resource(org)) for who in (actor, other)]))
    write("gateway-ca.crt", (root/"ca.crt").read_text())
    write("application.json", dict(databaseUrl=(root/"documents-runtime").read_text(),
            authorizationOrigin="https://fp-client:8443", workloadIdentity=workload))
    return

def encoded(value):
    return base64.urlsafe_b64encode(value).decode().rstrip("=")

def token(org, who, **extra):
    now = int(time.time())
    header = encoded(b'{"alg":"EdDSA","typ":"JWT"}')
    claims = encoded(json.dumps(dict(iss="fixture-issuer", aud="fp.authorization", sub=who, scope="authorization:check",
        iat=now, nbf=now, exp=now+5, jti=str(uuid4()), organization_id=org, action=action,
        resource_owner="org.fuzzypeanut.documents",resource_type="platform.route",resource_id="personal",
        capability_version="1.0.0", **extra)).encode())
    payload = f"{header}.{claims}"
    from tempfile import NamedTemporaryFile
    with NamedTemporaryFile(dir=root) as message:
        message.write(payload.encode())
        message.flush()
        signed = run("openssl","pkeyutl","-sign","-rawin","-inkey","issuer.pem","-in",message.name)
    return payload + "." + encoded(signed)

def request(method="GET", id=None, fields=None, revision=None, key=None, org="org-first", who=actor, expected=200, params=None, path="documents"):
    tls = ssl.create_default_context(cafile=root/"ca.crt")
    tls.load_cert_chain(root/"tls.crt",root/"tls.key")
    headers = {"Authorization":"Bearer "+token(org, who),"Content-Type":"application/json"}
    if method != "GET":
        headers["Idempotency-Key"] = key or str(uuid4())
    if revision:
        headers["If-Match"] = f'"{revision}"'
    query = dict(params or {})
    if id: query["id"] = id
    target = url.rsplit("/",1)[0] + "/" + path + ("?"+urlencode(query) if query else "")
    try:
        answer = urlopen(Request(target, method=method, headers=headers,
                                 data=json.dumps(fields).encode() if fields else None), context=tls, timeout=5)
    except HTTPError as error:
        answer = error
    with answer:
        assert answer.status == expected, (method, answer.status, expected)
        return json.load(answer)

def wait_for_documents():
    for _ in range(30):
        try:
            return request()
        except (URLError, AssertionError):
            time.sleep(1)
    raise AssertionError("Documents did not become ready")


def test():
    assert wait_for_documents()["items"] == []
    content = {"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Original wording"}]}]}
    payload = {"title":"First draft","content":content}
    request("POST", fields={"title":"Invalid","content":{"type":"paragraph"}}, expected=400)
    for invalid in (
        {"type":"doc","attrs":{"page":{"color":"red;display:none"}},"content":[{"type":"paragraph"}]},
        {"type":"doc","content":[{"type":"paragraph","content":[{"type":"image","attrs":{"src":"https://example.invalid/photo.png"}}]}]},
        {"type":"doc","content":[{"type":"unknown"}]},
    ):
        request("POST", fields={"title":"Invalid","content":invalid}, expected=400)
    key = str(uuid4())
    review = {"id":"c0123456789abcdef","quote":"Original","anchor":{"from":1,"to":9},"body":"Imported review"}
    payload_with_comments = {**payload,"importedComments":[review]}
    request("POST", fields={**payload,"importedComments":[{**review,"anchor":{"from":1,"to":1000}}]}, expected=400)
    request("POST", fields={**payload,"importedComments":[{**review,"authorId":str(other)}]}, expected=400)
    assert request()["items"] == []
    created = request("POST", fields=payload_with_comments, key=key, expected=201)
    doc_id = created["id"]
    assert request("POST", fields=payload_with_comments, key=key, expected=201) == created
    reviews=request(path=f"comments/{doc_id}")["items"]
    assert len(reviews) == 1
    assert reviews[0]["thread"]["body"] == review["body"]
    assert reviews[0]["thread"]["authorId"] == str(actor)
    request(path=f"comments/{doc_id}", org="org-second", expected=404)
    request("PUT", doc_id, payload_with_comments, 1, expected=400)
    request("POST", fields={**payload,"title":"Changed retry"}, key=key, expected=409)
    assert request(id=doc_id)["content"] == content
    assert request(org="org-second")["items"] == []
    request(id=doc_id, org="org-second", expected=404)
    request(id=doc_id, who=other, expected=404)
    request("PUT", doc_id, payload, 1, org="org-second", expected=404)
    request("DELETE", doc_id, revision=1, who=other, expected=404)
    request("PUT", doc_id, payload, expected=428)
    result = request("PUT", doc_id, {**payload,"title":"Second draft"}, 1)
    assert result["revision"] == 2
    request("PUT", doc_id, payload, 1, expected=412)
    assert request(id=doc_id, params={"revision":1})["title"] == "First draft"
    review_mark={"type":"reviewChange","attrs":{"id":"s0123456789abcdef","actor":actor,"time":1733000000000,"kind":"insertion","source":None}}
    forged_mark={**review_mark,"attrs":{**review_mark["attrs"],"actor":other}}
    change=lambda mark: {"stepType":"replace","from":1,"to":1,"slice":{"content":[{"type":"text","text":"Suggested ","marks":[mark]}]}}
    col_id=str(uuid4())
    col_path=f"collaboration/{doc_id}"
    version=request(path=col_path,params={"version":1})["version"]
    request("POST",path=col_path,fields={"version":version,"clientId":col_id,"steps":[change(forged_mark)]},expected=400)
    request("POST",path=col_path,fields={"version":version,"clientId":col_id,"steps":[change(review_mark)]},who=other,expected=404)
    accepted=request("POST",path=col_path,fields={"version":version,"clientId":col_id,"steps":[change(review_mark)]})
    assert accepted["accepted"]
    assert request(id=doc_id)["content"]["content"][0]["content"][0]["marks"]==[review_mark]
    sharing=f"sharing/{doc_id}"
    recipients=request("POST", path=sharing+"/recipients", fields={"query":"recipient"})["items"]
    assert [(item["id"], item["displayName"]) for item in recipients] == [(other, "Document recipient")]
    request("POST", path=sharing+"/recipients", fields={"query":"owner"}, who=other, expected=404)
    peer_client=str(uuid4())
    peer_mark={**review_mark,"attrs":{**review_mark["attrs"],"id":"sabcdef0123456789","actor":other}}
    decision={"stepType":"removeMark","from":1,"to":11,"mark":review_mark}
    version=accepted["version"]
    for role in ("viewer","commenter"):
        request("PUT",path=sharing,fields={"recipient":other,"role":role})
        assert request(path=col_path,params={"version":version},who=other)["role"] == role
        request("POST",path=col_path,fields={"version":version,"clientId":peer_client,"steps":[decision]},who=other,expected=403)
    request("PUT",path=sharing,fields={"recipient":other,"role":"editor"})
    accepted_by_peer=request("POST",path=col_path,fields={"version":version,"clientId":peer_client,"steps":[decision,change(peer_mark)]},who=other)
    assert accepted_by_peer["accepted"]
    result=request(path=col_path,params={"version":version})
    assert result["steps"] == [decision,change(peer_mark)]
    assert request(id=doc_id)["content"]["content"][0]["content"][0]["marks"]==[peer_mark]
    request("PUT",path=sharing,fields={"recipient":other,"role":"revoked"})
    request(path=col_path,params={"version":accepted_by_peer["version"]},who=other,expected=404)
    request("POST",path=col_path,fields={"version":accepted_by_peer["version"],"clientId":peer_client,"steps":[change(peer_mark)]},who=other,expected=404)
    print("PASS actor-bound suggestions, editor decisions, read-only roles, and withdrawal")
    doomed = request("POST", fields=payload, expected=201)["id"]
    request("DELETE", doomed, revision=1)
    request(id=doomed, expected=404)
    request(id=doomed, params={"revision":1}, expected=404)
    write("persistent-id", doc_id)
    print("PASS Documents CRUD, revision history, stale edits, exact replay and actor and tenant isolation")

def persisted():
    wait_for_documents()
    doc_id = (root/"persistent-id").read_text()
    assert request(id=doc_id)["title"] == "Second draft"
    assert request(id=doc_id, params={"revision":1})["title"] == "First draft"
    assert request(id=doc_id)["content"]["content"][0]["content"][0]["marks"][0]["type"] == "reviewChange"
    assert request(path=f"comments/{doc_id}")["items"][0]["thread"]["body"] == "Imported review"
    print("PASS Documents, imported reviews and revision history survive runtime restart")

if __name__ == "__main__":
    {"prepare":prepare,"crud":test,"persisted":persisted}[sys.argv[1]]()
