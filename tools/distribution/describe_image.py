"""Identify one exact Linux OCI image and verify its attached evidence and its notice bundles."""
import hashlib
import io
import json
import re
import sys
import tarfile
from urllib.parse import unquote

NOTICES = "usr/share/licenses/fuzzypeanut/"
NOTICE_FILES = ("LICENSE", "NOTICE", "THIRD-PARTY-NOTICES.txt", "components.cdx.json")


def components(purls):
    """Cargo crates and npm packages, the third-party components the BuildKit scanner cannot see on its own."""
    return {unquote(p) for p in purls if p.startswith(("pkg:cargo/", "pkg:npm/"))}


def notice_bundles(layers):
    """Every file under the notice directory, by path, and the CycloneDX components they list."""
    files = {}
    for layer in layers:
        with tarfile.open(fileobj=io.BytesIO(layer), mode="r:*") as fs:
            for member in fs.getmembers():
                name = member.name.removeprefix("./")
                if member.isfile() and name.startswith(NOTICES):
                    files[name] = fs.extractfile(member).read()
    bundles = {name[len(NOTICES):].split("/")[0] for name in files}
    if not bundles:
        raise ValueError("Notice bundle missing")
    listed = set()
    for bundle in bundles:
        missing = [f for f in NOTICE_FILES if f"{NOTICES}{bundle}/{f}" not in files]
        if missing:
            raise ValueError(f"Notice bundle {bundle} lacks {', '.join(missing)}")
        inventory = json.loads(files[f"{NOTICES}{bundle}/components.cdx.json"])
        listed |= components(c["purl"] for c in inventory["components"])
    return listed

def describe(archive, architecture, revision=None):
    """The digest of ARCHIVE's linux/ARCHITECTURE image; with REVISION, its org.opencontainers.image.revision label
    must name that commit (a moved application's pinned commit, PRD 0052 R-6)."""
    with tarfile.open(archive, "r:") as store:
        def read(path):
            with store.extractfile(path) as stream:
                return stream.read()

        def blob(descriptor):
            digest = descriptor["digest"]
            if not re.fullmatch(r"sha256:[a-f0-9]{64}", digest):
                raise ValueError("Invalid descriptor digest")
            content = read("blobs/sha256/" + digest.split(":")[1])
            if len(content) != descriptor["size"] or "sha256:" + hashlib.sha256(content).hexdigest() != digest:
                raise ValueError("OCI descriptor does not match bytes")
            return content

        index = json.loads(read("index.json"))
        descriptors = index["manifests"]
        if len(descriptors) == 1 and descriptors[0]["mediaType"] == "application/vnd.oci.image.index.v1+json":
            descriptors = json.loads(blob(descriptors[0]))["manifests"]
        images = [d for d in descriptors if d.get("platform", {}).get("os") == "linux"
                  and d["platform"].get("architecture") == architecture]
        image, = images
        manifest = json.loads(blob(image))
        config = json.loads(blob(manifest["config"]))
        if (config["os"], config["architecture"]) != ("linux", architecture):
            raise ValueError("Image platform mismatch")
        labels = config.get("config", {}).get("Labels") or {}
        if revision is not None and labels.get("org.opencontainers.image.revision") != revision:
            raise ValueError(f"Image was not built from {revision}")
        listed = notice_bundles(blob(layer) for layer in manifest["layers"])
        predicates, scanned = set(), set()
        for record in descriptors:
            tags = record.get("annotations", {})
            if tags.get("vnd.docker.reference.type") != "attestation-manifest":
                continue
            if tags.get("vnd.docker.reference.digest") != image["digest"]:
                continue
            for layer in json.loads(blob(record))["layers"]:
                statement = json.loads(blob(layer))
                if not any(s["digest"].get("sha256") == image["digest"].split(":")[1]
                           for s in statement["subject"]):
                    raise ValueError("Attestation does not describe the image")
                predicates.add(statement["predicateType"])
                if statement["predicateType"] == "https://spdx.dev/Document":
                    scanned |= components(ref["referenceLocator"] for package in statement["predicate"]["packages"]
                                          for ref in package.get("externalRefs", [])
                                          if ref.get("referenceType") == "purl")
        if "https://spdx.dev/Document" not in predicates or not any(
            p.startswith("https://slsa.dev/provenance/") for p in predicates
        ):
            raise ValueError("SBOM or provenance missing")
        # A binary built with cargo-auditable (the application repositories, PRD 0052 R-6) carries its crate list,
        # which the scanner reads too. That list comes from `cargo metadata`, so it also names crates that are not
        # compiled for the target (host-only proc-macro features, other platforms). notices.sh has already checked
        # the bundle against `cargo tree` for the target, so extra crates are allowed in the SBOM; every crate in the
        # bundle must still be in it, and nothing else may differ.
        extra = scanned - listed
        if listed - scanned or any(not purl.startswith("pkg:cargo/") for purl in extra):
            raise ValueError("SBOM differs from the notice bundles: not in SBOM "
                             f"{sorted(listed - scanned)}, not in notices {sorted(extra)}")
        if extra:
            print(f"SBOM also lists {len(extra)} crates from the binary's cargo-auditable record that `cargo tree` "
                  f"does not link for this target: {' '.join(sorted(extra))}", file=sys.stderr)
        return image["digest"]


if __name__ == "__main__":
    print(describe(*sys.argv[1:]))
