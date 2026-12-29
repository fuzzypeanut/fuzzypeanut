"""The signed metadata of a stable release, made from a published development release (PRD 0095 R-8). release.sh promote
runs it. No image, frontend or package is built: every byte comes from the candidate's own verified source tree.

  candidate TREE VERSION DIGEST
      Check that TREE is the original tree of the development release VERSION: its suite.json has DIGEST and supports
      only AMD64, its index was made with it, not by a later re-signing, and is at most 30 days old (R-9). Prints one
      line "NAME AMD64_DIGEST" for each platform image and "NAME AMD64_DIGEST VERSION INDEX_DIGEST" for each application,
      where VERSION is its stable version.
  image LAYOUT NAME AMD64_DIGEST INDEX_DIGEST
      Check that the pulled image index holds exactly the signed AMD64 image and its attestations.
  packages TREE CANDIDATE_PEM OFFICIAL PUBLISHER_KEY SERIAL OUT
      Verify the candidate's seven signed manifests, sign them again with the stable version and key and write
      OUT/manifests/APP-manifest.json, OUT/blobs/sha256 and OUT/index-unsigned.json. Nothing else in a manifest changes.
  bundle CANDIDATE_BUNDLE OFFICIAL VERSION BUNDLE TEMPLATE
      Copy the candidate's installer bundle with the stable release description and version, and its install.sh.in.
  suite TREE PACKAGES VERSION BUNDLE BOOTSTRAP [LAST_STABLE]
      Print the unsigned stable suite.json. It must be newer than LAST_STABLE (R-2).
"""
import base64
from datetime import datetime, timedelta, timezone
import gzip
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import tempfile

APPLICATIONS = ("contacts", "files", "documents", "spreadsheets", "presentations", "mail", "calendar")
INFRASTRUCTURE = ("postgres", "object-storage")
STAMP = "%Y-%m-%dT%H:%M:%SZ"
MAX_AGE = timedelta(days=30)
DEVELOPMENT = re.compile(r"((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*))-dev\.([1-9][0-9]*)")


def digest_of(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


def read_blob(folder, digest):
    data = (Path(folder) / "blobs" / "sha256" / digest.removeprefix("sha256:")).read_bytes()
    if digest_of(data) != digest:
        raise SystemExit(f"{digest} does not match its bytes")
    return data


def suite_of(tree):
    return json.loads((Path(tree) / "suite.json").read_bytes())


def packages_of(tree):
    """The candidate's current version of each application: (name, index entry, version, signed manifest)."""
    plugins = {plugin["id"]: plugin for plugin in json.loads((Path(tree) / "index.json").read_bytes())["plugins"]}
    suite = suite_of(tree)["platforms"]["amd64"]["packages"]
    for app in APPLICATIONS:
        plugin = plugins[f"org.fuzzypeanut.{app}"]
        version, = [entry for entry in plugin["versions"] if entry["version"] == suite[app]["version"] and not entry["revoked"]]
        yield app, plugin, version, json.loads(read_blob(tree, version["manifest"]["digest"]))


def stable_version(version):
    match = DEVELOPMENT.fullmatch(version)
    if not match:
        raise SystemExit(f"{version} is not a development version")
    return match[1]


def candidate(tree, version, digest):
    if digest_of((Path(tree) / "suite.json").read_bytes()) != digest:
        raise SystemExit(f"The candidate's suite.json does not have the digest {digest}")
    suite = suite_of(tree)
    if suite["version"] != version or suite["channel"] != "development":
        raise SystemExit(f"The candidate is not the development release {version}")
    if set(suite["platforms"]) != {"amd64"}:
        raise SystemExit("A stable release supports only AMD64 (#246)")
    source = json.loads((Path(tree) / "index.json").read_bytes())["source"]
    if source["serial"] != int(DEVELOPMENT.fullmatch(version)[2]):
        raise SystemExit("The candidate's index is not the one made with this release, so its age is unknown")
    age = datetime.now(timezone.utc) - datetime.strptime(source["generatedAt"], STAMP).replace(tzinfo=timezone.utc)
    if not timedelta(minutes=-10) <= age <= MAX_AGE:
        raise SystemExit(f"The candidate was made on {source['generatedAt']}; it must be at most {MAX_AGE.days} days old")
    platform = suite["platforms"]["amd64"]
    applications = {}
    for app, _, entry, manifest in packages_of(tree):
        image, = entry["images"]
        if image["platforms"] != {"amd64": platform["images"][app].split("@")[1]}:
            raise SystemExit(f"{app}: the index and suite.json name different images")
        applications[app] = f"{stable_version(entry['version'])} {image['index']['digest']}"
    for name, reference in sorted(platform["images"].items()):
        if name not in INFRASTRUCTURE:
            print(name, reference.split("@")[1], *([applications[name]] if name in applications else []))


def image(layout, name, amd64, index):
    children = json.loads(read_blob(layout, index))["manifests"]
    runnable = [child for child in children
                if child.get("annotations", {}).get("vnd.docker.reference.type") != "attestation-manifest"]
    if [(child["digest"], child["platform"]["os"], child["platform"]["architecture"]) for child in runnable] != \
            [(amd64, "linux", "amd64")]:
        raise SystemExit(f"{name}: the image index does not hold exactly the signed AMD64 image")
    if any(child["annotations"].get("vnd.docker.reference.digest") != amd64 for child in children if child not in runnable):
        raise SystemExit(f"{name}: an attestation belongs to another image")


def canonical(manifest):
    # The RFC 8785 form of the manifests: ASCII keys, strings, booleans and bounded integers. The candidate's own
    # signature is verified over the same form first, so a manifest for which it differed could not get here.
    unsigned = {**manifest, "integrity": {key: value for key, value in manifest["integrity"].items() if key != "signature"}}
    return json.dumps(unsigned, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()


def openssl(*args, data):
    with tempfile.TemporaryDirectory() as work:
        (Path(work) / "data").write_bytes(data)
        return subprocess.run(["openssl", "pkeyutl", *args, "-rawin", "-in", f"{work}/data"], check=True, capture_output=True).stdout


def packages(tree, pem, official, key, serial, out):
    official, out = json.loads(Path(official).read_bytes()), Path(out)
    (out / "blobs" / "sha256").mkdir(parents=True)
    (out / "manifests").mkdir()
    plugins = []
    # Everything the packages name stays as it is: frontends, capability contracts and image indexes.
    index = json.loads((Path(tree) / "index.json").read_bytes())
    replaced = {version["manifest"]["digest"] for plugin in index["plugins"] for version in plugin["versions"]}
    for path in sorted((Path(tree) / "blobs" / "sha256").iterdir()):
        if f"sha256:{path.name}" not in replaced:
            (out / "blobs" / "sha256" / path.name).write_bytes(read_blob(tree, f"sha256:{path.name}"))
    for app, plugin, entry, manifest in packages_of(tree):
        signature = manifest["integrity"]["signature"]
        with tempfile.NamedTemporaryFile() as file:
            file.write(base64.urlsafe_b64decode(signature + "=" * (-len(signature) % 4)))
            file.flush()
            try:
                openssl("-verify", "-pubin", "-inkey", pem, "-sigfile", file.name, data=canonical(manifest))
            except subprocess.CalledProcessError:
                raise SystemExit(f"{app}: the candidate's package signature does not verify") from None
        version = stable_version(manifest["version"])
        manifest["version"] = version
        manifest["integrity"]["keyId"] = official["publisher"]["keyId"]
        signature = openssl("-sign", "-inkey", key, data=canonical(manifest))
        manifest["integrity"]["signature"] = base64.urlsafe_b64encode(signature).decode().rstrip("=")
        data = json.dumps(manifest).encode()
        (out / "manifests" / f"{app}-manifest.json").write_bytes(data)
        (out / "blobs" / "sha256" / digest_of(data).removeprefix("sha256:")).write_bytes(data)
        plugins.append({"id": plugin["id"], "publisher": plugin["publisher"], "name": plugin["name"], "versions": [
            {**entry, "version": version, "manifest": {"digest": digest_of(data), "size": len(data)}}]})
    now, source = datetime.now(timezone.utc).replace(microsecond=0), official["source"]
    (out / "index-unsigned.json").write_text(json.dumps({
        "schemaVersion": "1.0.0",
        "source": {"name": source["name"], "serial": int(serial), "generatedAt": now.strftime(STAMP),
                   "expiresAt": (now + timedelta(days=source["expiresDays"])).strftime(STAMP)},
        "signingKey": {"keyId": source["indexKeyId"], "publicKey": "A" * 43},  # sign-index sets the public key
        "hosts": source["hosts"], "plugins": sorted(plugins, key=lambda plugin: plugin["id"]), "integrity": {}}))


def bundle(source, official, version, target, template):
    folder = "tools/installer/"
    changed = {folder + "official-release.json": Path(official).read_bytes(), folder + "RELEASE": f"{version}\n".encode()}
    seen = set()
    with tarfile.open(source, "r:gz") as old, Path(target).open("wb") as raw, \
            gzip.GzipFile(filename="", fileobj=raw, mode="wb", mtime=0) as packed, \
            tarfile.open(fileobj=packed, mode="w", format=tarfile.PAX_FORMAT) as new:
        for member in old:
            data = old.extractfile(member).read() if member.isfile() else None
            if member.name in changed:
                data = changed[member.name]
                member.size = len(data)
                seen.add(member.name)
            if member.name == folder + "ARCHITECTURES" and data != b"amd64\n":
                raise SystemExit("The candidate's installer is not for AMD64 only")
            if member.name == folder + "install.sh.in":
                Path(template).write_bytes(data)
                seen.add(member.name)
            new.addfile(member, io.BytesIO(data) if data is not None else None)
    if seen != changed.keys() | {folder + "install.sh.in"}:
        raise SystemExit("The candidate's installer bundle lacks a file that a stable release replaces")


def suite(tree, receipt, version, bundle_digest, bootstrap_digest, last=None):
    spec = importlib.util.spec_from_file_location("assemble_suite", Path(__file__).with_name("assemble-suite.py"))
    assemble = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(assemble)
    source = suite_of(tree)
    result = {"schemaVersion": 1, "version": version,
              "platforms": {"amd64": {"images": source["platforms"]["amd64"]["images"],
                                      "packages": json.loads(Path(receipt).read_bytes())}},
              "channel": "stable", "revision": source["revision"],
              "installer": {"fuzzypeanut-installer.tar.gz": bundle_digest, "install.sh": bootstrap_digest},
              "candidate": {"version": source["version"], "digest": digest_of((Path(tree) / "suite.json").read_bytes())}}
    if last:
        try:
            assemble.check_after(result, json.loads(Path(last).read_bytes()))
        except ValueError as error:
            raise SystemExit(str(error)) from None
    print(json.dumps(result, indent=2, sort_keys=True))


COMMANDS = {"candidate": (candidate, {3}), "image": (image, {4}), "packages": (packages, {6}), "bundle": (bundle, {5}),
            "suite": (suite, {5, 6})}
if len(sys.argv) < 2 or sys.argv[1] not in COMMANDS or len(sys.argv) - 2 not in COMMANDS[sys.argv[1]][1]:
    raise SystemExit(__doc__)
COMMANDS[sys.argv[1]][0](*sys.argv[2:])
