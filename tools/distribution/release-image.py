"""OCI helpers of the release workflow (PRD 0040 R-2, R-3, R-6, R-7).

  [--amd64-only] merge NAME TAG SOURCE REVISION AMD64_ARCHIVE [ARM64_ARCHIVE] LAYOUT
      Combine the requested single-platform OCI archives of build-image.sh into one OCI image layout whose image index
      lists each platform with its BuildKit SBOM and provenance attestations, tagged TAG. Refuses an archive
      without exactly one linux image for its architecture, without both attestations, or whose image is not from the
      expected repository and revision or lacks the neutral label of oci.sh (PRD 0095 R-7). Prints the multi-architecture index digest.
  reindex INDEX SERIAL DAYS
      Print INDEX unsigned, with a new serial, generatedAt now and expiresAt DAYS later (the weekly re-signing).
  revoked UNSIGNED PREVIOUS TRUST
      Print the unsigned index with the previous release's revoked versions carried forward, and the versions it
      lists that a publisher key no longer in TRUST signed marked revoked (R-11). PREVIOUS is its verified tree.
  revoke UNSIGNED CURRENT WITHDRAWN VERSION REASON
      Print the unsigned index of the release tree CURRENT with the packages of the release VERSION, whose verified tree
      is WITHDRAWN, marked revoked (PRD 0095 R-13). A package that CURRENT, a later release, still uses is kept.
  newer NEW CURRENT
      Fail unless the release tree NEW may replace CURRENT at the tag that installations follow: not an older version,
      and an index with a higher serial.
  [--amd64-only] referrers DISCOVERED
      Check `oras discover --format json` output: per platform, one notice bundle and one Trivy report.
"""
from datetime import datetime, timedelta, timezone
import hashlib
import importlib.util
import json
from pathlib import Path
import re
import sys
import tarfile

ARCHITECTURES = ("amd64", "arm64")
INDEX = "application/vnd.oci.image.index.v1+json"
NOTICE = "for production only when a signed stable release names its digest"  # image_notice in oci.sh
NOTICES_TYPE = "application/vnd.fuzzypeanut.notices.v1+tar"
TRIVY_TYPE = "application/vnd.fuzzypeanut.trivy.v1+json"
PLATFORM = "org.fuzzypeanut.platform"


def blob(layout, descriptor):
    content = (layout / "blobs" / "sha256" / descriptor["digest"].removeprefix("sha256:")).read_bytes()
    if len(content) != descriptor["size"] or "sha256:" + hashlib.sha256(content).hexdigest() != descriptor["digest"]:
        raise SystemExit(f"OCI descriptor {descriptor['digest']} does not match its bytes")
    return content


def put(layout, content):
    digest = hashlib.sha256(content).hexdigest()
    (layout / "blobs" / "sha256" / digest).write_bytes(content)
    return "sha256:" + digest, len(content)


def platform_children(layout, archive, name, arch, repository, revision):
    with tarfile.open(archive) as source:
        top = json.loads(source.extractfile("index.json").read())
        for member in source.getmembers():
            if member.isfile() and member.name.startswith("blobs/sha256/"):
                if not re.fullmatch(r"blobs/sha256/[a-f0-9]{64}", member.name):
                    raise SystemExit(f"{name} {arch}: invalid blob path")
                target = layout / member.name
                data = source.extractfile(member).read()
                if hashlib.sha256(data).hexdigest() != target.name:
                    raise SystemExit(f"{name} {arch}: blob digest mismatch")
                if not target.exists():
                    target.write_bytes(data)
    wrapped, = top["manifests"]
    if wrapped["mediaType"] != INDEX:
        raise SystemExit(f"{name} {arch}: expected the BuildKit image index with attestations")
    children = json.loads(blob(layout, wrapped))["manifests"]
    images = [c for c in children if c.get("platform", {}).get("os") == "linux"]
    if len(images) != 1 or images[0]["platform"].get("architecture") != arch:
        raise SystemExit(f"{name} {arch}: expected exactly one linux/{arch} image")
    image = images[0]
    config = json.loads(blob(layout, json.loads(blob(layout, image))["config"]))
    labels = config.get("config", {}).get("Labels", {})
    if (labels.get("org.opencontainers.image.source") != repository or
            labels.get("org.opencontainers.image.revision") != revision):
        raise SystemExit(f"{name} {arch}: expected {repository} at {revision}")
    if not labels.get("org.opencontainers.image.description", "").endswith(f": {NOTICE}"):
        raise SystemExit(f"{name} {arch}: the image is not labelled '{NOTICE}'")
    predicates = set()
    for child in children:
        annotations = child.get("annotations", {})
        if (annotations.get("vnd.docker.reference.type") == "attestation-manifest"
                and annotations.get("vnd.docker.reference.digest") == image["digest"]):
            predicates |= {layer.get("annotations", {}).get("in-toto.io/predicate-type")
                           for layer in json.loads(blob(layout, child))["layers"]}
    if "https://spdx.dev/Document" not in predicates or not any(
            str(p).startswith("https://slsa.dev/provenance/") for p in predicates):
        raise SystemExit(f"{name} {arch}: SBOM or provenance attestation missing")
    if len(children) != 2:
        raise SystemExit(f"{name} {arch}: expected one image and its attestation manifest")
    return children, labels["org.opencontainers.image.description"]


def merge(name, tag, repository, revision, *paths):
    *archives, layout = paths
    layout = Path(layout)
    (layout / "blobs" / "sha256").mkdir(parents=True)
    children = []
    descriptions = set()
    for arch, archive in zip(ARCHITECTURES, archives, strict=True):
        images, description = platform_children(layout, archive, name, arch, repository, revision)
        children += images
        descriptions.add(description)
    if len(descriptions) != 1:
        raise SystemExit(f"{name}: platform descriptions differ")
    index = {"schemaVersion": 2, "mediaType": INDEX, "manifests": children,
             "annotations": {"org.opencontainers.image.description": descriptions.pop(),
                             "org.opencontainers.image.version": tag,
                             "org.opencontainers.image.revision": revision,
                             "org.opencontainers.image.source": repository}}
    digest, size = put(layout, json.dumps(index, separators=(",", ":")).encode())
    (layout / "oci-layout").write_text('{"imageLayoutVersion":"1.0.0"}')
    (layout / "index.json").write_text(json.dumps({
        "schemaVersion": 2, "mediaType": INDEX,
        "manifests": [{"mediaType": INDEX, "digest": digest, "size": size,
                       "annotations": {"org.opencontainers.image.ref.name": tag}}]}))
    print(digest)


def reindex(path, serial, days):
    document = json.loads(Path(path).read_text())
    now = datetime.now(timezone.utc).replace(microsecond=0)
    stamp = "%Y-%m-%dT%H:%M:%SZ"
    if int(serial) <= document["source"]["serial"]:
        raise SystemExit("The new serial must exceed the published one")
    document["source"].update(serial=int(serial), generatedAt=now.strftime(stamp),
                              expiresAt=(now + timedelta(days=int(days))).strftime(stamp))
    document["integrity"] = {}
    print(json.dumps(document))


def revoked(path, previous, trust):
    """Prints the unsigned index PATH with the revoked versions of the previous release's verified tree PREVIOUS
    carried forward (R-11): every version it already marked revoked, and every version whose signed manifest names a
    publisher key TRUST, the committed trust, no longer holds active. A release that lists such a version as its own is
    refused: a revocation is final, and only a higher version replaces it. A plugin keeps at most 32 versions, its
    newest revoked ones."""
    document = json.loads(Path(path).read_text())
    active = {key_id for key_id, key in json.loads(Path(trust).read_text()).items() if key["status"] == "active"}
    plugins = {plugin["id"]: plugin for plugin in document["plugins"]}
    for plugin in json.loads((Path(previous) / "index.json").read_text())["plugins"]:
        for version in plugin["versions"]:
            if not version["revoked"]:
                if json.loads(blob(Path(previous), version["manifest"]))["integrity"]["keyId"] in active:
                    continue
                version = {**version, "revoked": True, "revokedReason": "signed by a withdrawn publisher key"}
            target = plugins.setdefault(plugin["id"], {"id": plugin["id"], "publisher": plugin["publisher"],
                                                      "name": plugin["name"], "versions": []})
            listed = next((entry for entry in target["versions"] if entry["version"] == version["version"]), None)
            if listed is None:
                target["versions"].append(version)
                print(f"revoked {plugin['id']} {version['version']}", file=sys.stderr)
            elif not listed["revoked"]:
                raise SystemExit(f"{plugin['id']} {version['version']} was revoked ({version['revokedReason']}). "
                                 "A new release needs a higher version of it")
    print_index(document, plugins)


def print_index(document, plugins):
    for plugin in plugins.values():
        current = [version for version in plugin["versions"] if not version["revoked"]]
        withdrawn = [version for version in plugin["versions"] if version["revoked"]]
        plugin["versions"] = current + withdrawn[max(0, len(withdrawn) + len(current) - 32):]
    document["plugins"] = sorted(plugins.values(), key=lambda plugin: plugin["id"])
    print(json.dumps(document))


def revoke(path, current, withdrawn, version, reason):
    if not 1 <= len(reason) <= 256 or not reason.isprintable():
        raise SystemExit("The reason must be one line of at most 256 characters")
    document = json.loads(Path(path).read_text())
    plugins = {plugin["id"]: plugin for plugin in document["plugins"]}
    listed = {plugin["id"]: plugin for plugin in json.loads((Path(withdrawn) / "index.json").read_text())["plugins"]}
    now, old = (json.loads((Path(tree) / "suite.json").read_text()) for tree in (current, withdrawn))
    if old["version"] != version:
        raise SystemExit(f"That release is {old['version']}, not {version}")
    used = {} if now["version"] == version else now["platforms"]["amd64"]["packages"]
    changed = False
    for app, package in sorted(old["platforms"]["amd64"]["packages"].items()):
        plugin_id, number = f"org.fuzzypeanut.{app}", package["version"]
        if app in used and used[app]["version"] == number:
            print(f"kept {plugin_id} {number}, which {now['version']} still uses", file=sys.stderr)
            continue
        entry, = [entry for entry in listed[plugin_id]["versions"] if entry["version"] == number]
        versions = plugins.setdefault(plugin_id, {**listed[plugin_id], "versions": []})["versions"]
        position = next((n for n, listed_entry in enumerate(versions) if listed_entry["version"] == number), None)
        if position is None:
            versions.append({**entry, "revoked": True, "revokedReason": reason})
        elif versions[position]["revoked"]:
            continue
        else:
            versions[position] = {**versions[position], "revoked": True, "revokedReason": reason}
        changed = True
        print(f"revoked {plugin_id} {number}", file=sys.stderr)
    if not changed:
        raise SystemExit(f"Nothing of {version} is left to revoke")
    print_index(document, plugins)


def newer(new, current):
    spec = importlib.util.spec_from_file_location("assemble_suite", Path(__file__).with_name("assemble-suite.py"))
    assemble = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(assemble)
    versions = [json.loads((Path(tree) / "suite.json").read_text())["version"] for tree in (new, current)]
    serials = [json.loads((Path(tree) / "index.json").read_text())["source"]["serial"] for tree in (new, current)]
    if assemble.precedence(versions[0]) < assemble.precedence(versions[1]):
        raise SystemExit(f"{versions[0]} is older than the published {versions[1]}")
    if serials[0] <= serials[1]:
        raise SystemExit(f"The index serial {serials[0]} is not above the published {serials[1]}")


def referrers(path):
    found = json.loads(Path(path).read_text()).get("referrers") or []
    seen = sorted((r.get("artifactType"), r.get("annotations", {}).get(PLATFORM)) for r in found)
    expected = sorted((kind, f"linux/{arch}") for kind in (NOTICES_TYPE, TRIVY_TYPE) for arch in ARCHITECTURES)
    if seen != expected:
        raise SystemExit(f"Expected referrers {expected}, found {seen}")


# Only an explicit qualification scope may reduce the archive or referrer set.
if sys.argv[1:2] == ["--amd64-only"]:
    ARCHITECTURES = ("amd64",)
    del sys.argv[1]

COMMANDS = {"merge": (merge, 5 + len(ARCHITECTURES)), "reindex": (reindex, 3), "revoked": (revoked, 3),
            "revoke": (revoke, 5), "newer": (newer, 2), "referrers": (referrers, 1)}
if len(sys.argv) < 2 or sys.argv[1] not in COMMANDS or len(sys.argv) - 2 != COMMANDS[sys.argv[1]][1]:
    raise SystemExit(__doc__)
COMMANDS[sys.argv[1]][0](*sys.argv[2:])
