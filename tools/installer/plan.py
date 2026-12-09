"""Validate a verified complete-suite manifest and emit the installation plan."""
import argparse
import json
from pathlib import Path
import re
import subprocess
import tempfile

DIGEST = re.compile(r"sha256:[a-f0-9]{64}\Z")
VERSION = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?\Z")
CORE = {"identity", "fp-auth", "authorization", "audit", "registry",
        "deployment-controller", "gateway", "shell"}
INFRASTRUCTURE = {"postgres", "object-storage"}
COMPOSE_IMAGES = {
    "postgres": "postgres",
    "identity": "identity",
    "fp-auth": "fp-auth",
    "admin-auth": "fp-auth",
    "authorization": "authorization",
    "audit": "audit",
    "registry": "registry",
    "app": "shell",
    "admin": "shell",
    "controller": "deployment-controller",
    "activator": "deployment-controller",
}
DEPENDENCIES = {
    "contacts": (),
    "documents": (),
    "spreadsheets": (),
    "presentations": (),
    "files": ("documents", "spreadsheets", "presentations"),
    "mail": ("contacts", "files", "documents", "spreadsheets", "presentations"),
    "calendar": ("contacts", "mail"),
}


def check(condition, message):
    if not condition:
        raise ValueError(message)


def keys(record, expected):
    check(isinstance(record, dict) and record.keys() == set(expected.split()),
          f"Expected fields: {expected}")


def unique(pairs):
    result = {}
    for key, value in pairs:
        check(key not in result, "Duplicate JSON field")
        result[key] = value
    return result


def resolve(manifest, architecture):
    keys(manifest, "schemaVersion version platforms")
    check(type(manifest["schemaVersion"]) is int and manifest["schemaVersion"] == 1, "Unsupported suite manifest schema")
    check(VERSION.fullmatch(manifest["version"]), "Invalid suite version")
    keys(manifest["platforms"], "amd64 arm64")
    for name, platform in manifest["platforms"].items():
        keys(platform, "images packages")
        keys(platform["images"], " ".join(CORE | DEPENDENCIES.keys() | INFRASTRUCTURE))
        keys(platform["packages"], " ".join(DEPENDENCIES))
        for image, ref in platform["images"].items():
            if image == "postgres":
                prefix = "docker.io/library/postgres@"
            elif image == "object-storage":
                prefix = "docker.io/versity/versitygw@"
            else:
                prefix = f"ghcr.io/fuzzypeanut/{image}@"
            check(ref.startswith(prefix) and DIGEST.fullmatch(ref.removeprefix(prefix)),
                  f"Invalid {name} image reference for {image}")
        for app, release in platform["packages"].items():
            keys(release, "version digest")
            check(VERSION.fullmatch(release["version"]) and DIGEST.fullmatch(release["digest"]),
                  f"Invalid {name} application release for {app}")
    platform = manifest["platforms"][architecture]
    return {"suite": manifest["version"], "architecture": architecture,
            "images": platform["images"],
            "activation": [{"application": app, **platform["packages"][app],
                            "providers": list(providers)}
                           for app, providers in DEPENDENCIES.items()]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path)
    parser.add_argument("signature", type=Path, help="Raw Ed25519 signature over the manifest bytes")
    parser.add_argument("trust_key", type=Path, help="Independently verified release public key in PEM format")
    parser.add_argument("architecture", choices=["amd64", "arm64"])
    parser.add_argument("--format", choices=["plan", "compose-images", "storage-images"], default="plan")
    args = parser.parse_args()
    try:
        content = args.manifest.read_bytes()
        check(len(content) <= 64 * 1024, "Suite manifest is too large")
        check(args.signature.stat().st_size == 64, "Invalid Ed25519 signature length")
        # Pass a single captured copy to both verification and parsing.
        with tempfile.NamedTemporaryFile() as manifest:
            manifest.write(content)
            manifest.flush()
            subprocess.run(["openssl", "pkeyutl", "-verify", "-rawin",
                            "-pubin", "-inkey", str(args.trust_key),
                            "-sigfile", str(args.signature), "-in", manifest.name],
                           check=True, stdout=subprocess.DEVNULL)
        result = resolve(json.loads(content, object_pairs_hook=unique), args.architecture)
        if args.format != "plan":
            services = COMPOSE_IMAGES if args.format == "compose-images" else {"storage": "object-storage"}
            result = {"services": {service: {"image": result["images"][image]}
                                   for service, image in services.items()}}
    except (OSError, subprocess.CalledProcessError, ValueError, TypeError, AttributeError) as error:
        parser.exit(1, f"Suite plan rejected: {error}\n")
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
