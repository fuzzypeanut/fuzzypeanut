"""Prepare the independently signed Contacts archive from exact local build outputs."""
import base64
from hashlib import sha256
import json
import os
from pathlib import Path
import subprocess
import sys

root, image, frontend, original_trust, *releases = sys.argv[1:]
version = releases[0] if releases else "1.0.0-dev.26"
root = Path(root)
operator = root / "operator"
private = Path(os.environ.get("FP_PUBLISHER_KEY", root / "ca" / "calendar-publisher.key"))
packages = root / "packages"
publisher = "org.fuzzypeanut"
plugin = publisher + ".contacts"
action = plugin + ".personal"
key_id = os.environ.get("FP_PUBLISHER_KEY_ID", publisher + ".fixture-key")
os.umask(0o077)

def openssl(*args):
    return subprocess.check_output(["openssl", *map(str, args)])

def encoded(value):
    return base64.urlsafe_b64encode(value).decode().rstrip("=")

def write(path, value):
    path.write_text(json.dumps(value))
    os.chown(path, -1, 999)
    path.chmod(0o640)

def stage(content):
    digest = sha256(content).hexdigest()
    path = packages / digest
    if not path.exists():
        path.write_bytes(content)
        path.chmod(0o444)
    return "sha256:" + digest

public = openssl("pkey", "-in", private, "-pubout", "-outform", "DER")[-32:]
trust = json.loads(Path(original_trust).read_text())
entry = dict(publisher=publisher, namespace=publisher, status="active", public_key=encoded(public))
if trust.get(key_id) != entry:
    raise SystemExit("Existing Contacts publisher trust requires review.")
repository, digest = image.split("@")
if not (packages / digest.removeprefix("sha256:")).is_file():
    raise SystemExit("The exact OCI manifest is missing.")
health = dict(path="/health", timeoutSeconds=2, periodSeconds=10)
api = Path(__file__).with_name("contacts.openapi.json").read_bytes()
suggestions = Path(__file__).with_name("contact-suggestions.openapi.json").read_bytes()
# Contextual actions 1.0.0 (PRD 0042): the point other applications contribute contact actions to.
contact_actions = Path(__file__).with_name("contact-actions.schema.json").read_bytes()
manifest = {
    "schemaVersion": "1.0.0",
    "id": plugin,
    "name": "Contacts",
    "description": "A personal address book for names, email addresses and telephone numbers.",
    "publisher": publisher,
    "version": version,
    "license": "Apache-2.0",
    "category": "application",
    "platform": ">=1.0.0 <2.0.0",
    "sdks": {"rust": ">=0.1.0 <0.2.0", "typescript": ">=0.1.0 <0.2.0"},
    "dependencies": [],
    "capabilities": {"provided": [{
        "id": plugin + ".lookup", "version": "1.0.0", "route": "personal",
        "contract": {"path": "/contact-suggestions.openapi.json", "digest": stage(suggestions)}
    }, {
        # CardDAV is served by the personal route, so its capability names the route's contract.
        "id": plugin + ".carddav", "version": "1.0.0", "route": "personal",
        "contract": {"path": "/contacts.openapi.json", "digest": stage(api)}
    }], "consumed": []},
    "permissions": {"definitions": [{"id": action, "description": "View and manage your own contacts in this organization"}],
                    "requests": [{"id": action, "optional": False}]},
    "services": [{"id": "api", "image": {"repository": repository, "digest": digest}, "port": 8080,
                  "health": {"liveness": health, "readiness": health}, "resources": {"cpuMillis": 250, "memoryMiB": 128},
                  "storage": {"database": True}, "migration": {"targetRevision": "0014", "mode": "expand"}}],
    "registrations": {"routes": [{"id": "personal", "prefix": "/api/v1/plugins/" + plugin, "service": "api",
                                   "methods": ["GET", "POST", "PUT", "DELETE"], "permission": action,
                                   "contract": {"path": "/contacts.openapi.json", "digest": stage(api)}}],
                      "resourceTypes": [],
                      "extensionPoints": [{"id": plugin + ".contact-actions", "version": "1.0.0",
                                           "contract": {"path": "/contact-actions.schema.json",
                                                        "digest": stage(contact_actions)}}]},
    "events": {"published": [], "subscribed": []},
    "upgrade": {"from": ">=1.0.0-dev.1 <2.0.0", "strategy": "compatible"},
    "integrity": {"keyId": key_id}
}
manifest["frontend"] = {"entrypoint": "/main.js", "mountApi": ">=1.0.0 <2.0.0",
                        "assets": [{"path": "/main.js", "digest": stage(Path(frontend).read_bytes())}]}
signed = root / "ca" / "contacts-manifest.payload"
signed.write_bytes(json.dumps(manifest, sort_keys=True, separators=(",", ":")).encode())
manifest["integrity"]["signature"] = encoded(openssl("pkeyutl", "-sign", "-rawin", "-inkey", private, "-in", signed))
write(operator / "contacts-manifest.json", manifest)
write(operator / "contacts-approval.json", {"grants": [action], "frontend": True})
