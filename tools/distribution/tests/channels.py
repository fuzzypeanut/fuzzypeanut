"""Release channels in the release tools (PRD 0095 R-4, R-7, R-10): suite assembly, image labels and key descriptions.

Needs no image, registry or release key. Run from anywhere with Python 3.11 and openssl."""
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest import mock

REPOSITORY = Path(__file__).resolve().parents[3]
TOOLS = REPOSITORY / "tools/distribution"
OFFICIAL = REPOSITORY / "tools/installer/official-release.json"
sys.path[:0] = [str(TOOLS), str(REPOSITORY / "tools/installer")]
from plan import DEPENDENCIES, resolve  # noqa: E402

DIGEST = "sha256:" + "a" * 64
NOTICE = "for production only when a signed stable release names its digest"
IMAGES = [line.split()[0] for line in (TOOLS / "images.tsv").read_text().splitlines()
          if line.strip() and not line.startswith("#")]


def load(name):
    spec = importlib.util.spec_from_file_location(name.replace("-", "_"), TOOLS / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class Scanner(unittest.TestCase):
    """The image that scans every release is chosen by a reviewed commit, never by a repository variable."""
    def test_workflows_read_only_switches_from_repository_variables(self):
        for path in sorted((REPOSITORY / ".github/workflows").glob("*.yml")):
            # Bracket access and the whole context would hide a name from this check.
            used = set(re.findall(r"\bvars\b[^A-Za-z]*([A-Za-z_]*)", re.sub(r"(?m)#.*$", "", path.read_text())))
            self.assertLessEqual(used, {"FP_RELEASE_ENABLED", "FP_STABLE_ENABLED"}, path.name)

    def test_the_scanner_is_named_in_one_place(self):
        digest = re.search(r"(?m)^trivy_image=aquasec/trivy@(sha256:[a-f0-9]{64})$", (TOOLS / "scanner.sh").read_text())[1]
        named = {path.name: re.findall(r"trivy@(sha256:[a-f0-9]{64})", path.read_text())
                 for folder in (REPOSITORY / ".github/workflows", TOOLS) for path in folder.iterdir() if path.is_file()}
        # The pinned tools of plugin-candidate.yml still expect the scanner in the environment.
        self.assertEqual({name: found for name, found in named.items() if found},
                         {"scanner.sh": [digest], "plugin-candidate.yml": [digest]})


class Assembly(unittest.TestCase):
    def assemble(self, *options, after=None, packages=None, **changes):
        inputs = {"version": "0.1.0-dev.7", "installer": {"fuzzypeanut-installer.tar.gz": DIGEST, "install.sh": DIGEST},
                  "platforms": {"amd64": {
                      "infrastructure": {"postgres": f"docker.io/library/postgres@{DIGEST}",
                                         "object-storage": f"docker.io/versity/versitygw@{DIGEST}"},
                      "packages": {app: {"version": "1.0.0", "digest": DIGEST} for app in DEPENDENCIES}}}}
        inputs["platforms"]["amd64"]["packages"].update(packages or {})
        inputs = {key: value for key, value in {**inputs, **changes}.items() if value is not None}
        with tempfile.TemporaryDirectory() as directory:
            work = Path(directory)
            (work / "amd64").mkdir()
            for image in IMAGES:
                (work / "amd64" / f"{image}.revision").write_text("c" * 40)
            (work / "inputs.json").write_text(json.dumps(inputs))
            if after is not None:
                (work / "after.json").write_text(json.dumps(after))
                options += ("--after", str(work / "after.json"))
            module = load("assemble-suite")
            with (mock.patch.object(module, "describe", lambda *_: DIGEST),
                  mock.patch.object(sys, "argv", ["assemble-suite.py", *options, str(work / "inputs.json"), directory]),
                  mock.patch("sys.stdout", io.StringIO()) as output, mock.patch("sys.stderr", io.StringIO())):
                module.main()
        return json.loads(output.getvalue())

    def refused(self, *options, **changes):
        with self.assertRaises(SystemExit) as refusal:
            self.assemble(*options, **changes)
        self.assertEqual(refusal.exception.code, 2)

    def test_a_release_is_development_unless_the_inputs_say_otherwise(self):
        suite = self.assemble("--amd64-only")
        self.assertEqual(suite["channel"], "development")
        resolve(suite, "amd64", "development")
        with self.assertRaises(ValueError):
            resolve(suite, "amd64", "stable")
        self.refused("--amd64-only", version="1.0.0")
        self.refused("--amd64-only", version="1.0.0-dev.1")

    def test_stable(self):
        stable = {"channel": "stable", "version": "1.0.0", "candidate": {"version": "0.1.0-dev.7", "digest": DIGEST}}
        suite = self.assemble("--amd64-only", **stable)
        self.assertEqual((suite["channel"], suite["candidate"], set(suite["platforms"])),
                         ("stable", stable["candidate"], {"amd64"}))
        resolve(suite, "amd64", "stable")
        with self.assertRaises(ValueError):
            resolve(suite, "amd64", "development")
        for change in ({"version": "1.0.0-dev.1"}, {"version": "0.1.0"}, {"candidate": None}, {"installer": None},
                       {"candidate": {"version": "1.0.0", "digest": DIGEST}}, {"channel": "development"}, {"channel": "beta"}):
            with self.subTest(change=change):
                self.refused("--amd64-only", **{**stable, **change})
        self.refused(**stable)  # both architectures

    def test_a_release_is_newer_than_the_last_stable_one_and_changes_no_published_version(self):
        """PRD 0095 A-2. The last stable release is 0.1.0 here, because an AMD64-only development release is 0.x (#246)."""
        def packages(version, digest=DIGEST, **others):
            return {app: {"version": others.get(app, version), "digest": digest} for app in DEPENDENCIES}
        other = "sha256:" + "b" * 64
        candidate = {"version": "0.1.0-dev.7", "digest": DIGEST}
        last = {**self.assemble("--amd64-only", channel="stable", version="1.0.0", candidate=candidate), "version": "0.1.0"}
        development = {"version": "0.1.1-dev.8", "packages": packages("1.0.1-dev.8", other)}
        self.assemble("--amd64-only", after=last, **development)
        for change in ({"version": "0.1.0-dev.8"}, {"version": "0.0.9-dev.8"},
                       {"packages": packages("1.0.1-dev.8", other, mail="1.0.0-dev.8")}):
            with self.subTest(change=change):
                self.refused("--amd64-only", after=last, **{**development, **change})
        # The next stable release keeps an application that did not change, and only that.
        stable = {"channel": "stable", "version": "1.0.1", "candidate": candidate}
        last["version"] = "1.0.0"
        self.assemble("--amd64-only", after=last, **stable)
        self.assemble("--amd64-only", after=last, packages={"mail": {"version": "1.0.1", "digest": other}}, **stable)
        self.refused("--amd64-only", after=last, packages={"mail": {"version": "1.0.0", "digest": other}}, **stable)
        self.refused("--amd64-only", after=last, packages={"mail": {"version": "1.00.0", "digest": other}}, **stable)
        self.refused("--amd64-only", after=last, packages={"mail": {"version": "0.9.0", "digest": DIGEST}}, **stable)
        self.refused("--amd64-only", after=last, **{**stable, "version": "1.0.0"})
        self.refused("--amd64-only", after={**last, "channel": "development"}, **stable)


class Labels(unittest.TestCase):
    def merge(self, description):
        """release-image.py merge of a minimal image with attestations, labelled DESCRIPTION."""
        blobs = {}

        def put(document):
            content = json.dumps(document).encode()
            digest = hashlib.sha256(content).hexdigest()
            blobs[digest] = content
            return {"digest": f"sha256:{digest}", "size": len(content)}
        config = put({"config": {"Labels": {"org.opencontainers.image.source": "https://example.org/x",
                                            "org.opencontainers.image.revision": "c" * 40,
                                            "org.opencontainers.image.description": description}}})
        image = put({"config": config})
        layers = [{"annotations": {"in-toto.io/predicate-type": kind}}
                  for kind in ("https://spdx.dev/Document", "https://slsa.dev/provenance/v1")]
        attestation = {**put({"layers": layers}), "annotations": {
            "vnd.docker.reference.type": "attestation-manifest", "vnd.docker.reference.digest": image["digest"]}}
        index = put({"manifests": [{**image, "platform": {"os": "linux", "architecture": "amd64"}}, attestation]})
        files = {f"blobs/sha256/{digest}": content for digest, content in blobs.items()}
        files["index.json"] = json.dumps({"manifests": [
            {**index, "mediaType": "application/vnd.oci.image.index.v1+json"}]}).encode()
        with tempfile.TemporaryDirectory() as directory:
            with tarfile.open(f"{directory}/x.oci.tar", "w") as archive:
                for name, content in files.items():
                    member = tarfile.TarInfo(name)
                    member.size = len(content)
                    archive.addfile(member, io.BytesIO(content))
            return subprocess.run([sys.executable, "-B", TOOLS / "release-image.py", "--amd64-only", "merge", "x", "t",
                                   "https://example.org/x", "c" * 40, f"{directory}/x.oci.tar", f"{directory}/out"],
                                  capture_output=True, text=True)

    def test_only_the_neutral_label_is_released(self):
        accepted = self.merge(f"FuzzyPeanut x: {NOTICE}")
        self.assertEqual(accepted.returncode, 0, accepted.stderr)
        for label in ("FuzzyPeanut x: development release, not for production", "FuzzyPeanut x: stable release", ""):
            with self.subTest(label=label):
                refused = self.merge(label)
                self.assertNotEqual(refused.returncode, 0)
                self.assertIn("is not labelled", refused.stderr)

    def test_both_builders_use_the_neutral_label(self):
        self.assertIn(f"image_notice='{NOTICE}'\n", (TOOLS / "oci.sh").read_text())
        for builder in ("build-image.sh", "build-plugin.sh"):
            self.assertRegex((TOOLS / builder).read_text(), r'image\.description=[^"]*: \$image_notice"')


class Keys(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.work = Path(directory.name)
        self.development = json.loads(OFFICIAL.read_text())
        self.stable = json.loads(OFFICIAL.read_text())
        self.stable.update(channel="stable", notice="stable release")
        self.stable["source"].update(name="fuzzypeanut-stable", indexKeyId="org.fuzzypeanut.stable-index-1")
        self.stable["publisher"]["keyId"] = "org.fuzzypeanut.stable-release-1"
        for name in ("development", "stable"):
            for key in ("publisher", "index"):
                subprocess.run(["openssl", "genpkey", "-algorithm", "ED25519", "-out", self.work / f"{name}-{key}.key"],
                               check=True, capture_output=True)
            self.write(name, getattr(self, name))
            self.assertEqual(self.run_keys("fill", name, name).returncode, 0)

    def write(self, name, document):
        (self.work / f"{name}.json").write_text(json.dumps(document))

    def run_keys(self, command, name, keys=None):
        files = [self.work / f"{keys}-{key}.key" for key in ("publisher", "index")] if keys else []
        return subprocess.run([sys.executable, "-B", TOOLS / "release-keys.py", command, self.work / f"{name}.json", *files],
                              capture_output=True, text=True)

    def test_each_channel_refuses_the_other_channels_keys(self):
        for channel, other in (("development", "stable"), ("stable", "development")):
            with self.subTest(channel=channel):
                accepted = self.run_keys("check", channel, channel)
                self.assertEqual(accepted.returncode, 0, accepted.stderr)
                self.assertIn("does not match", self.run_keys("check", channel, other).stderr)

    def test_a_description_belongs_to_one_channel(self):
        for channel, other in (("development", "stable"), ("stable", "development")):
            own, foreign = getattr(self, channel), getattr(self, other)
            for change in ({"channel": other}, {"notice": foreign["notice"]}, {"publisher": foreign["publisher"]},
                           {"source": {**own["source"], "name": foreign["source"]["name"]}},
                           {"source": {**own["source"], "indexKeyId": foreign["source"]["indexKeyId"]}}):
                with self.subTest(channel=channel, change=change):
                    self.write("changed", {**own, **change})
                    refused = self.run_keys("fill", "changed", channel)
                    self.assertNotEqual(refused.returncode, 0)
                    self.assertRegex(refused.stderr, "do not belong to its channel|is not a (development|stable) key")
        # The last development release will trust the stable key beside its own (R-11); a stable release never the reverse.
        filled = {name: json.loads((self.work / f"{name}.json").read_text()) for name in ("development", "stable")}
        self.write("both", {**filled["development"], "overlapPublishers": [filled["stable"]["publisher"]]})
        self.assertEqual(self.run_keys("trust", "both").returncode, 0)
        self.write("both", {**filled["stable"], "overlapPublishers": [filled["development"]["publisher"]]})
        self.assertIn("is not a stable key", self.run_keys("trust", "both").stderr)

    def test_a_revoked_key_is_named_and_not_committed_again(self):
        def keys(command, *arguments):
            return subprocess.run([sys.executable, "-B", TOOLS / "release-keys.py", command,
                                   self.work / "development.json", *arguments], capture_output=True, text=True)
        first, second = "org.fuzzypeanut.release-1", "org.fuzzypeanut.release-2"
        self.assertEqual(keys("add-publisher", self.work / "stable-publisher.key", second).returncode, 0)
        self.assertIn("is the signing key", keys("revoke-publisher", first).stderr)
        self.assertEqual(keys("sign-with", second).returncode, 0)
        self.assertEqual(keys("revoke-publisher", first).returncode, 0)
        document = json.loads((self.work / "development.json").read_text())
        self.assertEqual((document["revokedPublishers"], document["overlapPublishers"]), ([first], []))
        self.assertIn("revokedPublishers", keys("add-publisher", self.work / "development-publisher.key", first).stderr)


class Address(unittest.TestCase):
    def test_development_is_served_below_dev(self):
        official = json.loads(OFFICIAL.read_text())
        self.assertEqual(official["channel"], "development")
        self.assertEqual(official["source"]["url"], "https://fuzzypeanut.github.io/fuzzypeanut/dev/")
        workflow = (REPOSITORY / ".github/workflows/pages.yml").read_text()
        # The shared Pages job assembles both trees and checks each served one below the root of the site.
        self.assertIn(f"URL: {official['source']['url'].removesuffix('dev/')}\n", workflow)
        self.assertIn("for tree in dev stable; do\n", workflow)
        self.assertIn("release.sh pages ghcr.io/fuzzypeanut tools/installer/official-release.json", workflow)

    def test_each_workflow_reaches_only_its_own_keys(self):
        """R-10, A-7: a job with a stable key names a stable environment, and none of them can write packages with it."""
        workflows = REPOSITORY / ".github/workflows"
        for path in workflows.glob("*.yml"):
            text = path.read_text()
            self.assertEqual("secrets.FP_STABLE_" in text, path.name == "stable.yml", path.name)
            self.assertNotIn("secrets: inherit", text, path.name)
        stable = (workflows / "stable.yml").read_text()
        self.assertNotIn("secrets.FP_RELEASE_", stable)
        self.assertNotIn("pull_request", stable)
        jobs = {block.split(":", 1)[0].strip(): block for block in stable.split("\njobs:\n")[1].split("\n\n  ")
                if not block.lstrip().startswith("#")}
        jobs |= {block.split("\n  ")[1].split(":")[0]: block for block in stable.split("\njobs:\n")[1].split("\n\n  ")
                 if block.startswith("#")}
        self.assertEqual(set(jobs), {"check", "sign", "smoke", "publish", "resign", "revoke", "pages"})
        for name, block in jobs.items():
            environment = {"sign": "stable", "resign": "stable-index", "revoke": "stable"}.get(name)
            self.assertEqual("environment:" in block, environment is not None, name)
            self.assertEqual("secrets.FP_STABLE_INDEX_KEY" in block, environment is not None, name)
            self.assertEqual("secrets.FP_STABLE_PUBLISHER_KEY" in block, name == "sign", name)
            if environment:
                self.assertIn(f"    environment: {environment}\n", block)
        self.assertNotIn("packages: write", jobs["sign"])
        # R-13: a revocation is final. Only a run by hand on main that gives a reason makes one, and it promotes nothing.
        self.assertIn("if: github.event_name == 'workflow_dispatch' && inputs.revoke != '' && github.ref == 'refs/heads/main' &&",
                      jobs["revoke"])
        self.assertIn("inputs.revoke == ''", jobs["check"])
        self.assertIn("write-keys.sh --index-only", jobs["revoke"])


if __name__ == "__main__":
    unittest.main()
