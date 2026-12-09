"""Assemble an unsigned suite candidate from both OCI sets and signed-package metadata."""
import argparse
import json
from pathlib import Path
import re

from describe_image import describe

ARCHITECTURES = ("amd64", "arm64")
APPLICATIONS = {"contacts", "calendar", "mail", "documents", "spreadsheets", "presentations", "files"}
DIGEST = re.compile(r"sha256:[a-f0-9]{64}\Z")
VERSION = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?\Z")
INFRASTRUCTURE = {"postgres": "docker.io/library/postgres@", "object-storage": "docker.io/versity/versitygw@"}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("inputs", type=Path, help="Suite version and per-architecture infrastructure and Registry package metadata")
    parser.add_argument("artifacts", type=Path, help="Directory containing amd64 and arm64 OCI archive directories")
    args = parser.parse_args()
    metadata = json.loads(args.inputs.read_text())
    if set(metadata) != {"version", "platforms"} or not VERSION.fullmatch(metadata["version"]):
        parser.error("Expected a valid suite version and platform map")
    if set(metadata["platforms"]) != set(ARCHITECTURES):
        parser.error("Both supported architectures are required")
    inventory = {line.split()[0] for line in Path(__file__).with_name("images.tsv").read_text().splitlines()
                 if line.strip() and not line.lstrip().startswith("#")}
    result = {"schemaVersion": 1, "version": metadata["version"], "platforms": {}}
    revisions = set()
    for arch in ARCHITECTURES:
        source = metadata["platforms"][arch]
        if set(source) != {"infrastructure", "packages"} or set(source["infrastructure"]) != set(INFRASTRUCTURE):
            parser.error(f"Incomplete infrastructure metadata for {arch}")
        if set(source["packages"]) != APPLICATIONS:
            parser.error(f"Incomplete package metadata for {arch}")
        for name, prefix in INFRASTRUCTURE.items():
            ref = source["infrastructure"][name]
            if not ref.startswith(prefix) or not DIGEST.fullmatch(ref.removeprefix(prefix)):
                parser.error(f"Invalid infrastructure image for {name} on {arch}")
        for app, package in source["packages"].items():
            if set(package) != {"version", "digest"} or not VERSION.fullmatch(package["version"]) or not DIGEST.fullmatch(package["digest"]):
                parser.error(f"Invalid Registry package metadata for {app} on {arch}")
        images = dict(source["infrastructure"])
        for name in sorted(inventory):
            folder = args.artifacts / arch
            revision = (folder / f"{name}.revision").read_text().strip()
            if not re.fullmatch(r"[a-f0-9]{40}", revision):
                parser.error(f"Invalid source revision for {name} on {arch}")
            revisions.add(revision)
            digest = describe(folder / f"{name}.oci.tar", arch)
            images[name] = f"ghcr.io/fuzzypeanut/{name}@{digest}"
        result["platforms"][arch] = {"images": images, "packages": source["packages"]}
    if len(revisions) != 1:
        parser.error("Images were built from different revisions")
    for app in APPLICATIONS:
        if len({result["platforms"][arch]["packages"][app]["version"] for arch in ARCHITECTURES}) != 1:
            parser.error(f"Application versions differ by architecture for {app}")
    print(json.dumps(result, sort_keys=True, indent=2))


if __name__ == "__main__":
    main()
