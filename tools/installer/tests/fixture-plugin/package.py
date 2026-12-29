"""Publishes the fixture plugin to a local directory source (PRD 0031 IN-8). Test use only.

Runs as root in a disposable, network-less container: /fixture is this directory, /incoming/blobs holds the image's
blobs from `docker save`, /keys keeps the fixture's publisher and index keys, and /sources/fixture becomes the source
(`blobs/sha256`; the signed `index.json` is written by fixture-source.sh). Prints the values an administrator
confirms in the Shell: the publisher key and its fingerprint, and the index key's fingerprint.

  package.py IMAGE ARCH UID
"""
import base64
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

PLUGIN = "net.example.ledger"
KEY_ID = "net.example.ledger-release"
ACTION = PLUGIN + ".use"
image, arch, uid = sys.argv[1], sys.argv[2], int(sys.argv[3])
blobs, keys, source = Path("/incoming/blobs"), Path("/keys"), Path("/sources/fixture")


def openssl(*args):
    return subprocess.run(["openssl", *map(str, args)], check=True, capture_output=True).stdout


def key(name):
    path = keys / name
    if not path.exists():
        openssl("genpkey", "-algorithm", "ED25519", "-out", path)
    return path, openssl("pkey", "-in", path, "-pubout", "-outform", "DER")[-32:]


def put(data):
    (blobs / sha256(data).hexdigest()).write_bytes(data)
    return {"digest": "sha256:" + sha256(data).hexdigest(), "size": len(data)}


def canonical(document):
    return json.dumps(document, sort_keys=True, separators=(",", ":")).encode()


publisher, publisher_public = key("publisher.key")
_, index_public = key("index.key")
repository, digest = image.split("@")
frontend = put(Path("/fixture/main.js").read_bytes())
contract = put(Path("/fixture/ledger.openapi.json").read_bytes())
health = {"path": "/health", "timeoutSeconds": 2, "periodSeconds": 10}
manifest = {
    "schemaVersion": "1.0.0", "id": PLUGIN, "name": "Ledger", "description": "Fixture plugin for installation tests.",
    "publisher": "net.example", "version": "1.0.0", "license": "Apache-2.0", "category": "application",
    "settings": [],
    "platform": ">=1.0.0 <2.0.0", "sdks": {"python": ">=0.1.0 <0.2.0", "typescript": ">=0.1.0 <0.2.0"},
    "dependencies": [], "capabilities": {"provided": [], "consumed": []},
    "permissions": {"definitions": [{"id": ACTION, "description": "Open the ledger fixture"}],
                    "requests": [{"id": ACTION, "optional": False}]},
    "services": [{"id": "api", "image": {"repository": repository, "digest": digest}, "port": 8080,
                  "health": {"liveness": health, "readiness": health}, "resources": {"cpuMillis": 250, "memoryMiB": 128},
                  "storage": {"database": True}, "migration": {"targetRevision": "0001", "mode": "expand"},
                  "secretRefs": ["admin-token"]}],
    "registrations": {"routes": [{"id": "status", "prefix": "/api/v1/plugins/" + PLUGIN, "service": "api",
                                  "methods": ["GET"], "permission": ACTION,
                                  "contract": {"path": "/ledger.openapi.json", "digest": contract["digest"]}}],
                      "resourceTypes": []},
    "events": {"published": [], "subscribed": []},
    "upgrade": {"from": ">=1.0.0 <2.0.0", "strategy": "compatible"},
    "frontend": {"entrypoint": "/main.js", "mountApi": ">=1.0.0 <2.0.0",
                 "assets": [{"path": "/main.js", "digest": frontend["digest"]}]},
    "integrity": {"keyId": KEY_ID},
}
Path("/tmp/canonical").write_bytes(canonical(manifest))
signature = openssl("pkeyutl", "-sign", "-rawin", "-inkey", publisher, "-in", "/tmp/canonical")
manifest["integrity"]["signature"] = base64.urlsafe_b64encode(signature).decode().rstrip("=")
manifest_blob = put(json.dumps(manifest).encode())
index_bytes = (blobs / digest.removeprefix("sha256:")).read_bytes()
# An image index names one manifest per platform; a single-platform image is its own platform manifest.
platforms = [child["digest"] for child in json.loads(index_bytes).get("manifests", [])
             if child.get("platform", {}).get("os") == "linux" and child.get("platform", {}).get("architecture") == arch]
if "manifests" not in json.loads(index_bytes):
    platforms = [digest]
if len(platforms) != 1:
    raise SystemExit(f"the fixture image has no single linux/{arch} manifest")
now = datetime.now(timezone.utc).replace(microsecond=0)
index = {
    "schemaVersion": "1.0.0",
    "source": {"name": "fixture", "serial": 1, "generatedAt": now.strftime("%Y-%m-%dT%H:%M:%SZ"),
               "expiresAt": (now + timedelta(days=30)).strftime("%Y-%m-%dT%H:%M:%SZ")},
    "signingKey": {"keyId": "fixture-index", "publicKey": "A" * 43}, "hosts": [],
    "plugins": [{"id": PLUGIN, "publisher": "net.example", "name": "Ledger", "versions": [{
        "version": "1.0.0", "manifest": manifest_blob, "revoked": False,
        "images": [{"service": "api", "repository": repository,
                    "index": {"digest": digest, "size": len(index_bytes)}, "platforms": {arch: platforms[0]}}],
        "frontend": [{"path": "/main.js", **frontend}]}]}],
    "integrity": {},
}
(keys / "index-unsigned.json").write_text(json.dumps(index))
store = source / "blobs" / "sha256"
store.mkdir(parents=True, exist_ok=True)
for directory in (source, source / "blobs", store):
    os.chown(directory, uid, 999)
    directory.chmod(0o750)
for blob in blobs.iterdir():
    if "sha256:" + sha256(blob.read_bytes()).hexdigest() != "sha256:" + blob.name:
        raise SystemExit(f"blob {blob.name} does not match its digest")
    # The incoming directory is another mount: copy beside the store, then rename into place.
    partial = store / f".{blob.name}.partial"
    shutil.copyfile(blob, partial)
    os.chown(partial, uid, 999)
    partial.chmod(0o440)
    partial.replace(store / blob.name)
for path in keys.iterdir():
    os.chown(path, uid, -1)
encoded = base64.urlsafe_b64encode(publisher_public).decode().rstrip("=")
print(json.dumps({"publisherKey": encoded, "publisherFingerprint": sha256(publisher_public).hexdigest(),
                  "indexFingerprint": sha256(index_public).hexdigest()}))
