"""Make a signed directory source (PRD 0031) from a package that check-plugin-package.sh verified.

  local-source.py PACKAGE OUTPUT NAME ARCH

PACKAGE holds manifest.json, trust.json and blobs/, which already includes every image blob. OUTPUT gets site/ (a
source that needs no registry) and install.json, the public values an administrator confirms. The index key is
made here in a temporary directory and never kept: this is for tests, not for publication.
"""
import base64
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

package, output, name, arch = Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3], sys.argv[4]
raw = (package / "manifest.json").read_bytes()
manifest = json.loads(raw)
(key_id, trust), = json.loads((package / "trust.json").read_text()).items()
assert manifest["integrity"]["keyId"] == key_id, "the package names another publisher key"


def digest(data):
    return "sha256:" + sha256(data).hexdigest()


def encode(data):
    return base64.urlsafe_b64encode(data).decode().rstrip("=")


def openssl(*args):
    return subprocess.run(["openssl", *map(str, args)], check=True, capture_output=True).stdout


blobs = output / "site/blobs/sha256"
blobs.parent.mkdir(parents=True)
shutil.copytree(package / "blobs", blobs)
(blobs / sha256(raw).hexdigest()).write_bytes(raw)


def read(wanted):
    data = (blobs / wanted.removeprefix("sha256:")).read_bytes()
    assert digest(data) == wanted, f"{wanted} does not match its bytes"
    return data


service, = manifest["services"]
index = read(service["image"]["digest"])
platforms = {child["platform"]["architecture"]: child["digest"] for child in json.loads(index)["manifests"]
             if child.get("platform", {}).get("os") == "linux"}
assert arch in platforms, f"the package has no linux/{arch} image"
version = {
    "version": manifest["version"], "manifest": {"digest": digest(raw), "size": len(raw)}, "revoked": False,
    "images": [{"service": service["id"], "repository": service["image"]["repository"],
                "index": {"digest": service["image"]["digest"], "size": len(index)}, "platforms": platforms}],
    "frontend": [{"path": asset["path"], "digest": asset["digest"], "size": len(read(asset["digest"]))}
                 for asset in manifest["frontend"]["assets"]],
}
now = datetime.now(timezone.utc).replace(microsecond=0)
stamp = "%Y-%m-%dT%H:%M:%SZ"
with tempfile.TemporaryDirectory() as work:
    key, payload = Path(work, "index.key"), Path(work, "payload")
    openssl("genpkey", "-algorithm", "ED25519", "-out", key)
    public = openssl("pkey", "-in", key, "-pubout", "-outform", "DER")[-32:]
    document = {
        "schemaVersion": "1.0.0",
        "source": {"name": name, "serial": 1, "generatedAt": now.strftime(stamp),
                   "expiresAt": (now + timedelta(days=1)).strftime(stamp)},
        "signingKey": {"keyId": manifest["publisher"] + ".index", "publicKey": encode(public)},
        "hosts": [],
        "plugins": [{"id": manifest["id"], "publisher": manifest["publisher"], "name": manifest["name"],
                     "versions": [version]}],
        "integrity": {},
    }
    # ASCII keys, strings, booleans and integers only, so sorted compact JSON is the RFC 8785 form.
    payload.write_bytes(json.dumps(document, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode())
    document["integrity"]["signature"] = encode(openssl("pkeyutl", "-sign", "-rawin", "-inkey", key, "-in", payload))
(output / "site/index.json").write_text(json.dumps(document, ensure_ascii=False, separators=(",", ":")))

publisher = base64.urlsafe_b64decode(trust["public_key"] + "=")
(output / "install.json").write_text(json.dumps({
    "pluginId": manifest["id"], "name": manifest["name"], "version": manifest["version"], "source": name,
    "architecture": arch, "publisher": trust["publisher"], "namespace": trust["namespace"], "keyId": key_id,
    "publisherKey": trust["public_key"], "publisherFingerprint": sha256(publisher).hexdigest(),
    "indexFingerprint": sha256(public).hexdigest()}))
print(f"PASS made the source {name} with {manifest['id']} {manifest['version']} for linux/{arch}")
