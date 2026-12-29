"""Assemble an unsigned suite candidate from the requested OCI sets and signed-package metadata.

With `installer` digests in the inputs (the release workflow, PRD 0040 R-4, R-14), the result is a published release: it
also records its channel, the source revision and the installer files. The channel is "development" unless the inputs
say `"channel": "stable"` and name the promoted development release as `candidate` (PRD 0095 R-4). No release workflow
does so yet, and a suite is worth nothing without its publisher's signature."""
import argparse
import json
from pathlib import Path
import re

from describe_image import describe

ARCHITECTURES = ("amd64", "arm64")
APPLICATIONS = {"contacts", "calendar", "mail", "documents", "spreadsheets", "presentations", "files"}
DIGEST = re.compile(r"sha256:[a-f0-9]{64}\Z")
VERSION = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?\Z")
CHANNEL_VERSIONS = {"development": re.compile(r"[0-9]+\.[0-9]+\.[0-9]+-dev\.[0-9]+\Z"),
                    "stable": re.compile(r"[1-9][0-9]*\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\Z")}
RELEASE = re.compile(r"([0-9]+)\.([0-9]+)\.([0-9]+)(?:-dev\.([0-9]+))?\Z")
INSTALLER_FILES = {"fuzzypeanut-installer.tar.gz", "install.sh"}
INFRASTRUCTURE = {"postgres": "docker.io/library/postgres@", "object-storage": "docker.io/versity/versitygw@"}


def precedence(version):
    """The order of release versions: X.Y.Z-dev.N comes before X.Y.Z."""
    match = RELEASE.fullmatch(version)
    if not match:
        raise ValueError(f"{version} is not a release version")
    major, minor, patch, development = match.groups()
    return int(major), int(minor), int(patch), development is None, int(development or 0)


def check_after(suite, stable):
    """PRD 0095 R-2, R-3: SUITE must be newer than STABLE, the last stable release. Installations of STABLE could not
    update to an application version that is not, and a published version never gets another content."""
    if stable.get("channel") != "stable":
        raise ValueError("The last stable release is not a stable suite")
    if precedence(suite["version"]) <= precedence(stable["version"]):
        raise ValueError(f"suite {suite['version']} is not above the last stable release {stable['version']}")
    for app, package in sorted(suite["platforms"]["amd64"]["packages"].items()):
        last = stable["platforms"]["amd64"]["packages"][app]
        if precedence(package["version"]) < precedence(last["version"]):
            raise ValueError(f"{app} {package['version']} is not above the last stable version {last['version']}")
        # By precedence, not as text: 1.00.0 is 1.0.0 too.
        if precedence(package["version"]) == precedence(last["version"]) and package["digest"] != last["digest"]:
            raise ValueError(f"{app} {package['version']} is published with another content; it needs a higher version")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("inputs", type=Path, help="Suite version and per-architecture infrastructure and Registry package metadata")
    parser.add_argument("artifacts", type=Path, help="Directory containing amd64 and arm64 OCI archive directories")
    parser.add_argument("--amd64-only", action="store_true", help="AMD64 release: development before 1.0, or stable (#246)")
    parser.add_argument("--after", type=Path, metavar="SUITE",
                        help="The verified suite.json of the last stable release, which this release must be newer than")
    args = parser.parse_args()
    architectures = ("amd64",) if args.amd64_only else ARCHITECTURES
    metadata = json.loads(args.inputs.read_text())
    if set(metadata) - {"installer", "channel", "candidate"} != {"version", "platforms"} or not VERSION.fullmatch(metadata["version"]):
        parser.error("Expected a valid suite version and platform map")
    installer = metadata.get("installer")
    if installer is not None and (set(installer) != INSTALLER_FILES
                                  or not all(DIGEST.fullmatch(str(value)) for value in installer.values())):
        parser.error("Expected the digests of the installer bundle and install.sh")
    channel, candidate = metadata.get("channel", "development"), metadata.get("candidate")
    if channel not in CHANNEL_VERSIONS or (installer is None and ("channel" in metadata or candidate is not None)):
        parser.error("Expected a development or stable channel, with the installer")
    if installer is not None and not CHANNEL_VERSIONS[channel].fullmatch(metadata["version"]):
        parser.error(f"{metadata['version']} is not a {channel} version")
    if (channel == "stable") != (candidate is not None):
        parser.error("A stable release, and no other, names its candidate")
    if channel == "stable":
        if not args.amd64_only:
            parser.error("A stable release supports only AMD64 (#246)")
        if (set(candidate) != {"version", "digest"} or not DIGEST.fullmatch(str(candidate["digest"]))
                or not CHANNEL_VERSIONS["development"].fullmatch(str(candidate["version"]))):
            parser.error("Expected the candidate's development version and suite.json digest")
    elif args.amd64_only and (installer is None or not metadata["version"].startswith("0.")):
        parser.error("AMD64-only scope requires a stable release or a pre-1.0 development release, with its installer")
    if set(metadata["platforms"]) != set(architectures):
        parser.error(f"Expected release platforms {architectures}")
    inventory = {line.split()[0] for line in Path(__file__).with_name("images.tsv").read_text().splitlines()
                 if line.strip() and not line.lstrip().startswith("#")}
    result = {"schemaVersion": 1, "version": metadata["version"], "platforms": {}}
    revisions = set()
    for arch in architectures:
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
    if installer is not None:
        result.update(channel=channel, revision=revisions.pop(), installer=installer)
        if candidate is not None:
            result["candidate"] = candidate
    for app in APPLICATIONS:
        if len({result["platforms"][arch]["packages"][app]["version"] for arch in architectures}) != 1:
            parser.error(f"Application versions differ by architecture for {app}")
    if args.after:
        try:
            check_after(result, json.loads(args.after.read_text()))
        except (KeyError, ValueError) as error:
            parser.error(f"Refused after the last stable release: {error}")
    print(json.dumps(result, sort_keys=True, indent=2))


if __name__ == "__main__":
    main()
