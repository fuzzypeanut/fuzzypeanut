"""Check the staged OCI indexes against the release checkout and its standalone pins."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile

artifacts, layouts, revision = Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3]
architectures = sys.argv[4].split(",") if len(sys.argv) > 4 else ["amd64", "arm64"]
assert architectures in (["amd64"], ["amd64", "arm64"])
scope = ["--amd64-only"] if architectures == ["amd64"] else []
platform = "https://github.com/fuzzypeanut/fuzzypeanut"
pins = {p.get("image", p["id"].removeprefix("org.fuzzypeanut.")): (p["repository"], p["commit"])
        for p in json.loads(Path("compat/suite.json").read_text())["components"]}
images = [line.split()[0] for line in Path("tools/distribution/images.tsv").read_text().splitlines()
          if line.strip() and not line.startswith("#")]
for name in images:
    layout = layouts / name
    descriptor, = json.loads((layout / "index.json").read_bytes())["manifests"]
    raw = (layout / "blobs/sha256" / descriptor["digest"].removeprefix("sha256:")).read_bytes()
    assert descriptor["digest"] == "sha256:" + hashlib.sha256(raw).hexdigest()
    index = json.loads(raw)
    native = [child["platform"]["architecture"] for child in index["manifests"]
              if child.get("platform", {}).get("os") == "linux"]
    assert sorted(native) == architectures, (name, native, architectures)
    annotations = index["annotations"]
    expected = pins.get(name, (platform, revision))
    assert (annotations["org.opencontainers.image.source"], annotations["org.opencontainers.image.revision"]) == expected, name
    print("PASS", name, *expected)


def refuse(repository, commit, substitute=None):
    arch = architectures[-1] if substitute else "amd64"
    archives = [artifacts / target / f"{substitute if substitute and target == arch else 'fp-auth'}.oci.tar"
                for target in architectures]
    with tempfile.TemporaryDirectory() as work:
        result = subprocess.run([
            sys.executable, "-B", "tools/distribution/release-image.py", *scope, "merge", "fp-auth", "test", repository, commit,
            *archives, Path(work) / "out",
        ], capture_output=True, text=True)
        assert result.returncode and f"fp-auth {arch}: expected {repository} at {commit}" in result.stderr, result.stderr
        assert not (Path(work) / "out/index.json").exists()


source, commit = pins["fp-auth"]
refuse(platform, commit)
refuse(source, revision)
refuse(source, commit, "identity")
print("PASS refused wrong repository, wrong revision and substituted image before emitting an index")
