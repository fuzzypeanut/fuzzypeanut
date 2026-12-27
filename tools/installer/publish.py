"""The installation's local directory source (PRD 0031 increment 7, S-9; decision Q7).

The installer publishes the default applications it builds from this checkout here, signed with the installation's
local `org.fuzzypeanut` publisher key, and installs them from it through the same fetch, verification, provisioning and
activation path as a plugin an administrator installs in the Shell. Until PRD 0010 supplies the official source and
its index key, this is the only source a new installation has.

The networkless stage container sees one read-only application checkout and the inputs needed to sign that
application. Only the separate platform publisher mounts the private runtime directory at /owner. The source is
/owner/sources/local, served to the fetcher as file:///sources/local/ with an index and content-addressed blobs.

  index-key UID                 create the local index key (ca/index.key) once and print its fingerprint
  stage APP VERSION IMAGE       sign APP's package from /blobs and /main.js and emit the manifest
  package APP VERSION IMAGE ARCHES UID
                                publish the staged manifest and verified blobs from sources/.incoming-APP and
                                record the index entry for amd64, arm64 or both (PRD 0040 R-6)
  retain APP VERSION DIGEST ARCH UID  recover the signed package named by an active local installation receipt
  index SERIAL UID [OFFICIAL]   write the unsigned index of every recorded entry to sources/.index-unsigned.json,
                                for `fp-registry sign-index`; with the official release description
                                (tools/installer/official-release.json, PRD 0040), the official source's name, index
                                key ID, extra hosts and expiry instead of the local source's

The release workflow (PRD 0040) runs the same commands with the official publisher key at /publisher.key
and FP_PUBLISHER_KEY_ID set to the official key ID.
  install-index UID             install the signed index read from standard input as local/index.json
"""
import base64
from datetime import datetime, timedelta, timezone
from hashlib import file_digest, sha256
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

root = Path("/owner")
operator = root / "operator"
sources = root / "sources"
local = sources / "local"
store = local / "blobs" / "sha256"
entries = operator / "source-entries"
KEY_ID = os.environ.get("FP_PUBLISHER_KEY_ID", "org.fuzzypeanut.fixture-key")
OCI_INDEX = ("application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json")
os.umask(0o077)


def openssl(*args):
    return subprocess.run(["openssl", *map(str, args)], check=True, capture_output=True).stdout


def secure(path, data, uid, mode=0o640):
    """Writes path atomically, owned by the installation user and readable by the fetcher's group (999)."""
    partial = path.with_name(f".{path.name}.partial")
    partial.write_bytes(data)
    os.chown(partial, uid, 999)
    partial.chmod(mode)
    partial.replace(path)


def directories(uid):
    for path in (sources, local, local / "blobs", store, entries):
        path.mkdir(exist_ok=True)
        os.chown(path, uid, 999)
        path.chmod(0o750)


def index_key(uid):
    uid = int(uid)
    directories(uid)
    key = root / "ca" / "index.key"
    if not key.exists():
        partial = key.with_name(".index.key.partial")
        partial.unlink(missing_ok=True)
        openssl("genpkey", "-algorithm", "ED25519", "-out", partial)
        os.chown(partial, uid, -1)
        partial.chmod(0o600)
        partial.replace(key)
    public = openssl("pkey", "-in", key, "-pubout", "-outform", "DER")[-32:]
    print(sha256(public).hexdigest())


def digest_of(data):
    return "sha256:" + sha256(data).hexdigest()


def check_blob(path):
    if path.is_symlink() or not path.is_file():
        raise SystemExit(f"Expected a regular source blob: {path.name}")
    with path.open("rb") as stream:
        if file_digest(stream, "sha256").hexdigest() != path.name:
            raise SystemExit(f"Source blob {path.name} does not match its digest")


def validate_staging(blobs, destination):
    # Verify the bytes that the fetcher will read, including deduplicated blobs
    # left by a previous run. Leave the staging tree intact on failure.
    for blob in blobs.iterdir():
        check_blob(blob)
        target = destination / blob.name
        if target.exists() or target.is_symlink():
            check_blob(target)


def put(blobs, data):
    path = blobs / sha256(data).hexdigest()
    if path.is_symlink():
        raise SystemExit("Refusing a linked manifest blob")
    if not path.exists():
        with path.open("xb") as output:
            output.write(data)
    return {"digest": digest_of(data), "size": len(data)}


def stage(app, version, image):
    print(json.dumps(signed_manifest(app, version, image)))


def signed_manifest(app, version, image):
    """Run the standalone packager without access to the installer's private runtime."""
    blobs = Path("/blobs")
    frontend = Path("/main.js")
    key = Path("/publisher.key")
    work = Path(tempfile.mkdtemp())
    (work / "packages").symlink_to(blobs)
    (work / "ca").mkdir()
    (work / "operator").mkdir()
    if app in ("contacts", "mail", "files"):
        subprocess.run(["python", "-B", "/app/package.py", work, image, frontend,
                        "/trust.json", version], check=True, stdout=subprocess.DEVNULL,
                       env={**os.environ, "FP_PUBLISHER_KEY": str(key)})
        return json.loads((work / "operator" / f"{app}-manifest.json").read_text())
    if app == "calendar":
        unsigned = subprocess.run(["python", "-B", "/app/package.py", image, frontend, blobs, KEY_ID,
                                   "--contacts-contract", "/contacts.json"],
                                  check=True, capture_output=True).stdout
        manifest = json.loads(unsigned)
        # The template fixes the local release's version; an official release sets its own.
        manifest["version"] = version
        # ASCII keys and values, booleans and bounded integers only, so sorted compact JSON is the RFC 8785 form.
        canonical = json.dumps(manifest, sort_keys=True, separators=(",", ":")).encode()
        (work / "canonical").write_bytes(canonical)
        signature = openssl("pkeyutl", "-sign", "-rawin", "-inkey", key, "-in", work / "canonical")
        manifest["integrity"]["signature"] = base64.urlsafe_b64encode(signature).decode().rstrip("=")
        return manifest
    output = work / "manifest.json"
    subprocess.run(["python", "-B", "/app/package.py", blobs, image, frontend, key, output,
                    "--version", version, "--key-id", KEY_ID], check=True, stdout=subprocess.DEVNULL)
    return json.loads(output.read_text())


def declared(manifest, field):
    return sorted({name for service in manifest["services"] for name in service.get(field, [])})


def approval(manifest):
    """What the installer confirms, as `catalog source-install` derives it: every requested permission, the signed
    frontend, each egress profile bound to the operator profile of the same name and each secret generated where
    the manifest declares it, otherwise supplied by the operator. `suite.sh update` approves the same."""
    generated = set(declared(manifest, "generatedSecrets"))
    return {"grants": [request["id"] for request in manifest["permissions"]["requests"]],
            "frontend": "frontend" in manifest,
            "inputs": {"egress": {profile: profile for profile in declared(manifest, "egressProfiles")},
                       "secrets": {name: "generated" if name in generated else "operator"
                                   for name in declared(manifest, "secretRefs")}}}


def package(app, version, image, arches, uid):
    uid = int(uid)
    directories(uid)
    incoming = sources / f".incoming-{app}"
    blobs = incoming / "blobs"
    manifest = json.loads((incoming / "manifest.json").read_bytes())
    if manifest["id"] != f"org.fuzzypeanut.{app}" or manifest["version"] != version:
        raise SystemExit(f"{app}: unexpected staged application or version")
    manifest_bytes = json.dumps(manifest).encode()
    manifest_blob = put(blobs, manifest_bytes)
    validate_staging(blobs, store)
    entry = package_entry(app, manifest, manifest_blob, blobs, image.split("@")[1], arches)
    # Each blob moves in whole, so the source never holds a partial blob under its digest.
    for blob in blobs.iterdir():
        target = store / blob.name
        if target.exists():
            blob.unlink()
            continue
        os.chown(blob, uid, 999)
        blob.chmod(0o440)
        blob.replace(target)
    record_package(app, manifest, entry, uid)


def retain(app, version, digest, arch, uid):
    """An older checkout could overwrite a source entry without changing the active release.
    Recover its byte-identical signed manifest. The Registry still verifies every blob and signature."""
    if not re.fullmatch(r"sha256:[a-f0-9]{64}", digest):
        raise SystemExit(f"{app}: invalid manifest digest in installation receipt")
    blob = store / digest.removeprefix("sha256:")
    check_blob(blob)
    manifest = json.loads(blob.read_bytes())
    if manifest["id"] != f"org.fuzzypeanut.{app}" or manifest["version"] != version:
        raise SystemExit(f"{app}: the retained manifest does not match the installed release")
    if len(manifest.get("services", [])) != 1:
        raise SystemExit(f"{app}: retaining a local suite package requires exactly one service")
    image = manifest["services"][0]["image"]
    descriptor = {"digest": digest, "size": blob.stat().st_size}
    entry = package_entry(app, manifest, descriptor, store, image["digest"], arch)
    record_package(app, manifest, entry, int(uid))
    print(f'{image["repository"]}@{image["digest"]}')


def package_entry(app, manifest, manifest_blob, blobs, index_digest, arches):
    index_bytes = (blobs / index_digest.removeprefix("sha256:")).read_bytes()
    document = json.loads(index_bytes)
    platforms = {}
    for arch in arches.split(","):
        if document.get("mediaType") in OCI_INDEX:
            matching = [child["digest"] for child in document["manifests"]
                        if child.get("platform", {}).get("os") == "linux"
                        and child.get("platform", {}).get("architecture") == arch]
            if len(matching) != 1:
                raise SystemExit(f"{app}: the image index has no single linux/{arch} manifest")
            platforms[arch] = matching[0]
        elif len(arches.split(",")) == 1:
            platforms[arch] = index_digest
        else:
            raise SystemExit(f"{app}: several architectures need an image index")
    assets = []
    for asset in manifest["frontend"]["assets"]:
        size = (blobs / asset["digest"].removeprefix("sha256:")).stat().st_size
        assets.append({"path": asset["path"], "digest": asset["digest"], "size": size})
    entry = {"id": manifest["id"], "publisher": manifest["publisher"], "name": manifest["name"],
             "version": {"version": manifest["version"], "manifest": manifest_blob, "revoked": False,
                         "images": [{"service": service["id"], "repository": service["image"]["repository"],
                                     "index": {"digest": index_digest, "size": len(index_bytes)},
                                     "platforms": platforms} for service in manifest["services"]],
                         "frontend": assets}}
    if any(service["image"]["digest"] != index_digest for service in manifest["services"]):
        raise SystemExit(f"{app}: every service must run the image published with it")
    return entry


def record_package(app, manifest, entry, uid):
    secure(operator / f"{app}-manifest.json", json.dumps(manifest).encode(), uid)
    secure(operator / f"{app}-approval.json", json.dumps(approval(manifest)).encode(), uid)
    secure(entries / f"{app}.json", json.dumps(entry).encode(), uid)


def index(serial, uid, official=None):
    uid = int(uid)
    directories(uid)
    plugins = []
    for path in sorted(entries.glob("*.json")):
        entry = json.loads(path.read_text())
        plugins.append({"id": entry["id"], "publisher": entry["publisher"], "name": entry["name"],
                        "versions": [entry["version"]]})
    now = datetime.now(timezone.utc).replace(microsecond=0)
    stamp = "%Y-%m-%dT%H:%M:%SZ"
    # A local source may serve an expired index (Q6); ten years keeps the Shell from warning in ordinary use.
    name, key_id, days, hosts = "local", "local-index", 3650, []
    if official:
        source = json.loads(Path(official).read_text())["source"]
        name, key_id, days, hosts = source["name"], source["indexKeyId"], source["expiresDays"], source["hosts"]
    document = {
        "schemaVersion": "1.0.0",
        "source": {"name": name, "serial": int(serial), "generatedAt": now.strftime(stamp),
                   "expiresAt": (now + timedelta(days=days)).strftime(stamp)},
        # sign-index sets the public key from the private key it signs with.
        "signingKey": {"keyId": key_id, "publicKey": "A" * 43},
        "hosts": hosts,
        "plugins": sorted(plugins, key=lambda plugin: plugin["id"]),
        "integrity": {},
    }
    secure(sources / ".index-unsigned.json", json.dumps(document).encode(), uid, 0o600)


def install_index(uid):
    uid = int(uid)
    directories(uid)
    signed = sys.stdin.buffer.read().strip()
    document = json.loads(signed)
    if not document.get("integrity", {}).get("signature"):
        raise SystemExit("the index is not signed")
    secure(local / "index.json", signed, uid)
    (sources / ".index-unsigned.json").unlink(missing_ok=True)


COMMANDS = {"index-key": index_key, "stage": stage, "package": package, "retain": retain,
            "index": index, "install-index": install_index}
if __name__ == "__main__":
    if len(sys.argv) < 2 or sys.argv[1] not in COMMANDS:
        raise SystemExit(__doc__)
    COMMANDS[sys.argv[1]](*sys.argv[2:])
