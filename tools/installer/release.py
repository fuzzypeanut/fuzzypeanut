"""The released installer's official source and publisher trust (PRD 0040 increment 4, R-8).

Runs as root in a disposable, network-less container with the installation's private runtime directory at /owner,
the fetched release at /release (read-only: the verified index.json and blobs/sha256) and the bundle's
official-release.json at /official.json.

  trust              the Registry trust file for the release publisher keys, for exactly the org.fuzzypeanut
                     namespace; keys trusted before and no longer committed stay in it, revoked (R-11)
  trust-add TRUST    for `suite.sh update`: the same file from TRUST, the Registry's current trust, with every committed
                     key added and no other key changed (PRD 0095 R-17)
  trust-revoke TRUST the same, with the keys of the namespace that are no longer committed revoked. Neither touches the
                     keys of another namespace, which an administrator trusted in the Shell. Both print the file
  source UID ARCH    the official local directory source, /owner/sources/official (file:///sources/official/): the
                     verified index and, for each non-revoked plugin version, its manifest, every blob the manifest
                     names by {path, digest} (frontend assets, migrations), its image index
                     and ARCH's platform manifest, configuration and layers, each checked against its digest. The
                     fetcher (group 999) reads it; nothing else does.
  approvals UID      operator/APP-approval.json for each active application version, for `suite.sh update`
"""
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import shutil
import sys

owner = Path("/owner")
release = Path("/release")
official = json.loads(Path("/official.json").read_text())
os.umask(0o077)


def secure(path, data, owner_id=-1, mode=0o640):
    partial = path.with_name(f".{path.name}.partial")
    partial.write_bytes(data)
    os.chown(partial, owner_id, 999)
    partial.chmod(mode)
    partial.replace(path)


def trust(installed=None, revoke=True):
    """Every committed publisher key (the signing key and any overlap key, R-11) active for exactly the namespace.
    A key the installation trusted before but the release no longer commits is kept, revoked: the Registry never
    forgets a key ID, and a revoked key is never trusted again. INSTALLED is the trust so far, by default the file's."""
    namespace = official["namespace"]
    keys = [official["publisher"], *official.get("overlapPublishers", [])]
    if namespace != "org.fuzzypeanut" or not all(re.fullmatch(r"[A-Za-z0-9_-]{43}", key["publicKey"]) for key in keys):
        raise SystemExit("official-release.json holds no release publisher key")
    path = owner / "operator" / "publisher-trust.json"
    if installed is None:
        installed = json.loads(path.read_text()) if path.exists() else {}
    trusted = {key_id: {**entry, "status": "revoked"} if revoke and entry["namespace"] == namespace else entry
               for key_id, entry in installed.items()}
    for key in keys:
        earlier = installed.get(key["keyId"])
        if earlier and earlier["public_key"] != key["publicKey"]:
            raise SystemExit(f"{key['keyId']} names another key than the one this installation trusts")
        status = "revoked" if earlier and earlier["status"] == "revoked" else "active"
        trusted[key["keyId"]] = {"publisher": namespace, "namespace": namespace, "status": status,
                                 "public_key": key["publicKey"]}
    secure(path, json.dumps(trusted).encode())
    return trusted


def blob(digest):
    if not re.fullmatch(r"sha256:[a-f0-9]{64}", digest):
        raise SystemExit(f"invalid digest {digest}")
    path = release / "blobs" / "sha256" / digest.removeprefix("sha256:")
    if "sha256:" + sha256(path.read_bytes()).hexdigest() != digest:
        raise SystemExit(f"{digest} does not match its content")
    return path


def references(node):
    """Every blob a manifest names by {path, digest}, as the Registry collects them (migrations, assets and more)."""
    if isinstance(node, list):
        return [digest for item in node for digest in references(item)]
    if isinstance(node, dict):
        found = [node["digest"]] if isinstance(node.get("path"), str) and isinstance(node.get("digest"), str) else []
        return found + [digest for value in node.values() for digest in references(value)]
    return []


def source(uid, arch):
    uid = int(uid)
    index = (release / "index.json").read_bytes()
    wanted = []
    for plugin in json.loads(index)["plugins"]:
        # A revoked version cannot be fetched (VERSION_REVOKED); the release does not carry its blobs.
        for version in (version for version in plugin["versions"] if not version["revoked"]):
            wanted.append(version["manifest"]["digest"])
            wanted += references(json.loads(blob(version["manifest"]["digest"]).read_bytes()))
            wanted += [asset["digest"] for asset in version["frontend"]]
            for image in version["images"]:
                platform = image["platforms"][arch]
                manifest = json.loads(blob(platform).read_bytes())
                wanted += [image["index"]["digest"], platform, manifest["config"]["digest"]]
                wanted += [layer["digest"] for layer in manifest["layers"]]
    sources = owner / "sources"
    target = sources / "official"
    store = target / "blobs" / "sha256"
    for path in (sources, target, target / "blobs", store):
        path.mkdir(exist_ok=True)
        os.chown(path, uid, 999)
        path.chmod(0o750)
    for digest in dict.fromkeys(wanted):
        destination = store / digest.removeprefix("sha256:")
        if destination.exists():
            continue
        partial = destination.with_name(f".{destination.name}.partial")
        shutil.copyfile(blob(digest), partial)
        os.chown(partial, uid, 999)
        partial.chmod(0o440)
        partial.replace(destination)
    # The index goes in last, so the source never lists a plugin whose blobs are not all there.
    secure(target / "index.json", index, uid)


def approval(manifest):
    """What the installer confirms, exactly as publish.py's approval() for a checkout and `catalog source-install`
    derive it: every requested permission, the signed frontend, each egress profile bound to the operator profile of
    the same name, and each secret generated where the manifest declares it, otherwise supplied by the operator."""
    def declared(field):
        return sorted({name for service in manifest["services"] for name in service.get(field, [])})
    generated = set(declared("generatedSecrets"))
    return {"grants": [request["id"] for request in manifest["permissions"]["requests"]],
            "frontend": "frontend" in manifest,
            "inputs": {"egress": {profile: profile for profile in declared("egressProfiles")},
                       "secrets": {name: "generated" if name in generated else "operator"
                                   for name in declared("secretRefs")}}}


def approvals(uid):
    """Approve the single active version of each application. Revoked versions in the verified
    index are refusal records only: their manifests need not exist in the release."""
    prefix = official["namespace"] + "."
    for plugin in json.loads((release / "index.json").read_bytes())["plugins"]:
        active = [version for version in plugin["versions"] if version.get("revoked") is not True]
        if not plugin["id"].startswith(prefix) or len(active) != 1 or active[0].get("revoked") is not False:
            raise SystemExit(f"the release index lists an unexpected plugin entry: {plugin['id']}")
        manifest = json.loads(blob(active[0]["manifest"]["digest"]).read_bytes())
        secure(owner / "operator" / f"{plugin['id'].removeprefix(prefix)}-approval.json",
               json.dumps(approval(manifest)).encode(), int(uid))


COMMANDS = {"trust": (trust, 0),
            "trust-add": (lambda installed: print(json.dumps(trust(json.loads(installed), revoke=False))), 1),
            "trust-revoke": (lambda installed: print(json.dumps(trust(json.loads(installed)))), 1),
            "source": (source, 2), "approvals": (approvals, 1)}
if len(sys.argv) < 2 or sys.argv[1] not in COMMANDS or len(sys.argv) - 2 != COMMANDS[sys.argv[1]][1]:
    raise SystemExit(__doc__)
COMMANDS[sys.argv[1]][0](*sys.argv[2:])
