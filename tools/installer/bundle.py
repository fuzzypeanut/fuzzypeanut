"""Emit preflight operations for a freshly verified suite plan."""
import json
import sys
from pathlib import Path

from plan import DEPENDENCIES

bundle = Path(sys.argv[1])
plan = json.load(sys.stdin)
arch = plan["architecture"]
packages = {entry["application"]: {"version": entry["version"], "digest": entry["digest"]}
            for entry in plan["activation"]}
print(arch, plan["images"]["registry"], sep="\t")
for name, image in sorted(plan["images"].items()):
    print("image", name, image, sep="\t")
for name in DEPENDENCIES:
    manifest = json.loads((bundle / f"{name}.json").read_text())
    image = plan["images"][name]
    repository, digest = image.split("@")
    services = manifest["services"]
    if (manifest["id"] != f"org.fuzzypeanut.{name}" or manifest["version"] != packages[name]["version"]
        or len(services) != 1 or services[0]["image"]["repository"] != repository
        or services[0]["image"]["digest"] != digest):
        raise SystemExit(f"Signed package metadata does not match the suite plan for {name}.")
    print("package", name, packages[name]["digest"], sep="\t")
