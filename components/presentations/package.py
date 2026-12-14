"""Build a signed development bundle from local, digest-pinned Presentations artifacts."""
import argparse
import base64
from hashlib import sha256
import json
from pathlib import Path
import re
import subprocess
import tempfile

parser = argparse.ArgumentParser()
parser.add_argument("blobs", type=Path)
parser.add_argument("image")
parser.add_argument("frontend", type=Path)
parser.add_argument("key", type=Path)
parser.add_argument("manifest", type=Path)
parser.add_argument("--version", default="1.0.0-dev.1")
parser.add_argument("--key-id", default="org.fuzzypeanut.presentations-fixture-key")
args = parser.parse_args()

repository, separator, digest = args.image.partition("@")
if not separator or not re.fullmatch(r"sha256:[a-f0-9]{64}", digest):
    parser.error("provide an exact OCI manifest reference")
if not (args.blobs / digest[7:]).is_file():
    parser.error("the OCI manifest must already be present in the blob directory")

def stage(path):
    content = path.read_bytes()
    digest = sha256(content).hexdigest()
    blob = args.blobs / digest
    if not blob.exists():
        with blob.open("xb") as output:
            output.write(content)
    return "sha256:" + digest

plugin = "org.fuzzypeanut.presentations"
action = plugin + ".personal"
health = {"path":"/health", "timeoutSeconds":2, "periodSeconds":10}
manifest = {
    "schemaVersion": "1.0.0", "id": plugin, "name": "Presentations",
    "description": "Write and manage personal decks.",
    "publisher": "org.fuzzypeanut", "version": args.version,
    "license": "Apache-2.0", "category": "application",
    "platform": ">=1.0.0 <2.0.0", "sdks": {"rust": ">=0.1.0 <0.2.0", "typescript": ">=0.1.0 <0.2.0"},
    "dependencies": [], "capabilities": {"provided": [{"id":plugin+".resources","version":"1.0.0","route":"personal",
        "contract":{"path":"/office-resources.openapi.json","digest":stage(Path(__file__).with_name("office-resources.openapi.json"))}}], "consumed": []},
    "permissions": {"definitions": [{"id":action,"description":"Manage your own presentations in this organization"}],
                    "requests": [{"id":action,"optional":False}]},
    "services": [{"id":"api","image":{"repository":repository,"digest":digest},"port":8080,
                  "health":{"liveness":health,"readiness":health},"resources":{"cpuMillis":250,"memoryMiB":384},
                  "storage":{"database":True},"audit":True,"migration":{"targetRevision":"0003","mode":"expand"}}],
    "registrations": {"navigation":{"version":"1.0.0","parent":"org.fuzzypeanut.files"},
                      "routes":[{"id":"personal","prefix":"/api/v1/plugins/" + plugin,"service":"api",
                                 "methods":["GET","POST","PUT","DELETE"],"permission":action,
                                 "contract":{"path":"/presentations.openapi.json","digest":stage(Path(__file__).with_name("presentations.openapi.json"))}}],
                      "resourceTypes":[]},
    "events":{"published":[],"subscribed":[]},
    "upgrade":{"from":">=1.0.0-dev.1 <2.0.0","strategy":"compatible"},
    "frontend":{"entrypoint":"/main.js","mountApi":">=1.0.0 <2.0.0",
                "assets":[{"path":"/main.js","digest":stage(args.frontend)}]},
    "integrity":{"keyId":args.key_id},
}
canonical = json.dumps(manifest, sort_keys=True, separators=(",", ":")).encode()
# Ed25519's one-shot OpenSSL provider requires a regular file for its input.
with tempfile.NamedTemporaryFile() as payload:
    payload.write(canonical)
    payload.flush()
    signature = subprocess.check_output(
        ["openssl","pkeyutl","-sign","-rawin","-inkey",str(args.key),"-in",payload.name],
    )
manifest["integrity"]["signature"] = base64.urlsafe_b64encode(signature).decode().rstrip("=")
with args.manifest.open("x") as output:
    json.dump(manifest, output)
