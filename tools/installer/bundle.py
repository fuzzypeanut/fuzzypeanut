"""Emit preflight operations for a previously verified installation plan."""
import json
from pathlib import Path

from plan import DEPENDENCIES, resolve

plan = json.loads(Path("/installation/verified-plan/plan.json").read_text())
arch = plan["architecture"]
packages = {entry["application"]: {"version": entry["version"], "digest": entry["digest"]}
            for entry in plan["activation"]}
platform = {"images": plan["images"], "packages": packages}
expected = resolve({"schemaVersion": 1, "version": plan["suite"],
                    "platforms": {"amd64": platform, "arm64": platform}}, arch)
if expected["activation"] != plan["activation"]:
    raise SystemExit("The prepared suite activation plan has an invalid inventory or order.")
print(arch, plan["images"]["registry"], sep="\t")
for name, image in sorted(plan["images"].items()):
    print("image", name, image, sep="\t")
for name in DEPENDENCIES:
    manifest = json.loads(Path(f"/bundle/{name}.json").read_text())
    image = plan["images"][name]
    repository, digest = image.split("@")
    services = manifest["services"]
    if (manifest["id"] != f"org.example.{name}" or manifest["version"] != packages[name]["version"]
        or len(services) != 1 or services[0]["image"]["repository"] != repository
        or services[0]["image"]["digest"] != digest):
        raise SystemExit(f"Signed package metadata does not match the suite plan for {name}.")
    print("package", name, packages[name]["digest"], sep="\t")
