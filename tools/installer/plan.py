"""Validate a verified complete-suite manifest and emit the installation plan."""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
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
# Each application's capability providers, which are activated before it. Calendar requires Contacts (its manifest
# declares a required dependency, and the Registry refuses Calendar without it); the other edges are optional.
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


INSTALLER_FILES = {"fuzzypeanut-installer.tar.gz", "install.sh"}


def resolve(manifest, architecture):
    # A published release (PRD 0040 R-4, R-7, R-14) also names its channel, source revision and installer files.
    released = {"channel", "revision", "installer"}
    check(isinstance(manifest, dict) and (manifest.keys() == {"schemaVersion", "version", "platforms"}
                                          or manifest.keys() == {"schemaVersion", "version", "platforms"} | released),
          "Expected fields: schemaVersion version platforms [channel revision installer]")
    if "channel" in manifest:
        check(manifest["channel"] == "development", "Only development releases are published")
        check(isinstance(manifest["revision"], str) and re.fullmatch(r"[a-f0-9]{40}", manifest["revision"]),
              "Invalid source revision")
        keys(manifest["installer"], " ".join(sorted(INSTALLER_FILES)))
        check(all(isinstance(value, str) and DIGEST.fullmatch(value) for value in manifest["installer"].values()),
              "Invalid installer digest")
    check(type(manifest["schemaVersion"]) is int and manifest["schemaVersion"] == 1, "Unsupported suite manifest schema")
    check(VERSION.fullmatch(manifest["version"]), "Invalid suite version")
    # #246 permits only signed pre-1.0 development releases to omit ARM64.
    platforms = manifest["platforms"]
    if (manifest.get("channel") == "development" and re.fullmatch(r"0\.[0-9]+\.[0-9]+-dev\.[0-9]+", manifest["version"])
            and isinstance(platforms, dict) and platforms.keys() == {"amd64"}):
        check(architecture == "amd64", "This development release supports only Linux AMD64")
    else:
        keys(platforms, "amd64 arm64")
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



def compose_override(plan, services):
    return {"services": {service: {"image": plan["images"][image]}
                         for service, image in services.items()}}


def prepare(plan, digest, directory):
    """Commit one verified plan and its outputs without replacing existing installation state."""
    entries = {
        "plan.json": {"manifestDigest": digest, **plan},
        "compose-images.json": compose_override(plan, COMPOSE_IMAGES),
        "storage-images.json": compose_override(plan, {"storage": "object-storage"}),
    }
    os.umask(0o077)
    destination = directory / "verified-plan"
    with (directory / ".prepare.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if destination.exists():
            for name, entry in entries.items():
                check(json.loads((destination / name).read_text()) == entry,
                      "Existing prepared release differs. Use a fresh directory or the verified update procedure.")
            return {"state": "already-prepared", "manifestDigest": digest}
        temporary = Path(tempfile.mkdtemp(prefix=".verify-", dir=directory))
        try:
            for name, entry in entries.items():
                with (temporary / name).open("x") as output:
                    json.dump(entry, output, sort_keys=True, indent=2)
                    output.write("\n")
                    output.flush()
                    os.fsync(output.fileno())
            temporary.rename(destination)
            flag = os.O_RDONLY | os.O_DIRECTORY
            descriptor = os.open(directory, flag)
            try:
                os.fsync(descriptor)
            finally:
                os.close(descriptor)
        finally:
            if temporary.exists():
                shutil.rmtree(temporary)
        return {"state": "prepared", "manifestDigest": digest}

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path)
    parser.add_argument("signature", type=Path, help="Raw Ed25519 signature over the manifest bytes")
    parser.add_argument("trust_key", type=Path, help="Independently verified release public key in PEM format")
    parser.add_argument("architecture", choices=["amd64", "arm64"])
    parser.add_argument("--format", choices=["plan", "compose-images", "storage-images"], default="plan")
    parser.add_argument("--prepare", type=Path, help="Commit a verified plan in this installation directory")
    args = parser.parse_args()
    if args.prepare is not None and args.format != "plan":
        parser.error("--prepare and --format cannot be combined")
    try:
        content = args.manifest.read_bytes()
        check(len(content) <= 64 * 1024, "Suite manifest is too large")
        check(args.signature.stat().st_size == 64, "Invalid Ed25519 signature length")
        # Pass a single captured copy to both verification and parsing.
        public_key = subprocess.run(["openssl", "pkey", "-pubin", "-in", str(args.trust_key),
                                     "-outform", "DER"], check=True, capture_output=True).stdout
        # RFC 8410 SubjectPublicKeyInfo with absent parameters and a 32-byte Ed25519 key.
        prefix = bytes.fromhex("302a300506032b6570032100")
        check(len(public_key) == 44 and public_key.startswith(prefix), "Expected an Ed25519 release key")
        with tempfile.NamedTemporaryFile() as manifest, tempfile.NamedTemporaryFile() as trusted:
            manifest.write(content)
            manifest.flush()
            trusted.write(public_key)
            trusted.flush()
            subprocess.run(["openssl", "pkeyutl", "-verify", "-rawin",
                            "-pubin", "-keyform", "DER", "-inkey", trusted.name,
                            "-sigfile", str(args.signature), "-in", manifest.name],
                           check=True, stdout=subprocess.DEVNULL)
        result = resolve(json.loads(content, object_pairs_hook=unique), args.architecture)
        if args.prepare is not None:
            digest = "sha256:" + hashlib.sha256(content).hexdigest()
            result = prepare(result, digest, args.prepare)
        elif args.format != "plan":
            services = COMPOSE_IMAGES if args.format == "compose-images" else {"storage": "object-storage"}
            result = compose_override(result, services)
    except (OSError, subprocess.CalledProcessError, ValueError, TypeError, AttributeError) as error:
        parser.exit(1, f"Suite plan rejected: {error}\n")
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
