"""Check the staged OCI indexes against the release checkout and its standalone pins."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile

artifacts, layouts, revision = Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3]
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
    annotations = json.loads(raw)["annotations"]
    expected = pins.get(name, (platform, revision))
    assert (annotations["org.opencontainers.image.source"], annotations["org.opencontainers.image.revision"]) == expected, name
    print("PASS", name, *expected)


def refuse(repository, commit, arm_image, arch):
    with tempfile.TemporaryDirectory() as work:
        result = subprocess.run([
            sys.executable, "-B", "tools/distribution/release-image.py", "merge", "fp-auth", "test", repository, commit,
            artifacts / "amd64/fp-auth.oci.tar", artifacts / f"arm64/{arm_image}.oci.tar", Path(work) / "out",
        ], capture_output=True, text=True)
        assert result.returncode and f"fp-auth {arch}: expected {repository} at {commit}" in result.stderr, result.stderr
        assert not (Path(work) / "out/index.json").exists()


source, commit = pins["fp-auth"]
refuse(platform, commit, "fp-auth", "amd64")
refuse(source, revision, "fp-auth", "amd64")
refuse(source, commit, "identity", "arm64")
print("PASS refused wrong repository, wrong revision and mixed source archives before emitting an index")
