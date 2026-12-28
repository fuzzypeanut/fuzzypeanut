import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from plan import CORE, DEPENDENCIES, INFRASTRUCTURE, resolve


class SuitePlan(unittest.TestCase):
    def test_installer_follows_the_verified_plan(self):
        assignments = [line for line in Path(__file__).with_name("suite.sh").read_text().splitlines()
                       if line.startswith("apps=(")]
        self.assertEqual(assignments, ["apps=(" + " ".join(DEPENDENCIES) + ")"])

    def setUp(self):
        digest = "sha256:" + "a" * 64
        refs = {name: f"ghcr.io/fuzzypeanut/{name}@{digest}" for name in CORE | DEPENDENCIES.keys()}
        self.assertEqual(INFRASTRUCTURE, {"postgres", "object-storage"})
        refs.update(postgres=f"docker.io/library/postgres@{digest}",
                    **{"object-storage": f"docker.io/versity/versitygw@{digest}"})
        platform = {"images": refs,
                    "packages": {app: {"version": "1.0.0-dev.1", "digest": digest} for app in DEPENDENCIES}}
        self.suite = {"schemaVersion": 1, "version": "0.1.0-dev.1",
                      "platforms": {"amd64": platform, "arm64": platform}}

    def test_inventory_and_order(self):
        plan = resolve(self.suite, "arm64")
        completed = set()
        for entry in plan["activation"]:
            self.assertTrue(completed.issuperset(entry["providers"]))
            completed.add(entry["application"])
        self.assertEqual(completed, set(DEPENDENCIES))

    def test_calendar_installs_after_contacts(self):
        # Calendar requires Contacts, so a plan that activates Calendar has activated Contacts first.
        order = [entry["application"] for entry in resolve(self.suite, "amd64")["activation"]]
        self.assertIn("contacts", DEPENDENCIES["calendar"])
        self.assertLess(order.index("contacts"), order.index("calendar"))

    def test_files_precedes_each_office_editor(self):
        for arch in ("amd64", "arm64"):
            with self.subTest(architecture=arch):
                activation = resolve(self.suite, arch)["activation"]
                order = [entry["application"] for entry in activation]
                providers = {entry["application"]: entry["providers"] for entry in activation}
                self.assertEqual(providers["files"], [])
                for editor in ("documents", "spreadsheets", "presentations"):
                    self.assertIn("files", providers[editor])
                    self.assertLess(order.index("files"), order.index(editor))

    def test_published_release_fields(self):
        digest = "sha256:" + "b" * 64
        self.suite.update(channel="development", revision="c" * 40,
                          installer={"fuzzypeanut-installer.tar.gz": digest, "install.sh": digest})
        self.assertEqual(resolve(self.suite, "amd64")["suite"], "0.1.0-dev.1")
        for field, value in (("channel", "production"), ("revision", "main"),
                             ("installer", {"install.sh": digest})):
            with self.subTest(field=field):
                suite = {**self.suite, field: value}
                with self.assertRaises(ValueError):
                    resolve(suite, "amd64")
        partial = {key: value for key, value in self.suite.items() if key != "installer"}
        with self.assertRaises(ValueError):
            resolve(partial, "amd64")

    def test_amd64_development_release_never_promises_arm64(self):
        platform = self.suite["platforms"].pop("arm64")
        with self.assertRaises(ValueError):
            resolve(self.suite, "amd64")  # no release metadata
        digest = "sha256:" + "b" * 64
        self.suite.update(channel="development", revision="c" * 40,
                          installer={"fuzzypeanut-installer.tar.gz": digest, "install.sh": digest})
        self.assertEqual(resolve(self.suite, "amd64")["architecture"], "amd64")
        with self.assertRaisesRegex(ValueError, "Only development releases"):
            resolve({**self.suite, "channel": "production"}, "amd64")
        with self.assertRaisesRegex(ValueError, "only Linux AMD64"):
            resolve(self.suite, "arm64")
        # After stable 1.0.0 the next development base is above it (PRD 0095 R-3).
        self.assertEqual(resolve({**self.suite, "version": "1.0.1-dev.1"}, "amd64")["suite"], "1.0.1-dev.1")
        for version in ("0.1.0", "0.1.0-beta.1", "1.0.0", "1.0.1-rc.1"):
            with self.subTest(version=version), self.assertRaises(ValueError):
                resolve({**self.suite, "version": version}, "amd64")
        for invalid in ({}, {"arm64": platform}, {"amd64": platform, "other": platform}):
            with self.assertRaises(ValueError):
                resolve({**self.suite, "platforms": invalid}, "amd64")

    def stable(self):
        digest = "sha256:" + "b" * 64
        return {**self.suite, "version": "1.0.0", "channel": "stable", "revision": "c" * 40,
                "installer": {"fuzzypeanut-installer.tar.gz": digest, "install.sh": digest},
                "candidate": {"version": "0.1.0-dev.7", "digest": digest},
                "platforms": {"amd64": self.suite["platforms"]["amd64"]}}

    def test_stable_release_is_amd64_only_and_names_its_candidate(self):
        # PRD 0095 A-3.
        stable = self.stable()
        self.assertEqual(resolve(stable, "amd64", "stable")["suite"], "1.0.0")
        with self.assertRaisesRegex(ValueError, "only Linux AMD64 .*ARM64 is not supported yet"):
            resolve(stable, "arm64")
        for version in ("1.0.0-dev.1", "1.0.0-rc.1", "1.0.0+build", "0.9.0", "1.0", "01.0.0"):
            with self.subTest(version=version), self.assertRaises(ValueError):
                resolve({**stable, "version": version}, "amd64")
        digest = stable["candidate"]["digest"]
        for candidate in (None, {}, {"version": "1.0.0", "digest": digest}, {"version": "0.1.0-dev.7", "digest": "latest"}):
            with self.subTest(candidate=candidate), self.assertRaises(ValueError):
                resolve({**stable, "candidate": candidate}, "amd64")
        with self.assertRaises(ValueError):
            resolve({key: value for key, value in stable.items() if key != "candidate"}, "amd64")
        with self.assertRaises(ValueError):
            resolve({**stable, "platforms": self.suite["platforms"]}, "amd64")

    def test_each_channel_refuses_the_other(self):
        stable = self.stable()
        development = {key: value for key, value in stable.items() if key != "candidate"}
        development.update(channel="development", version="0.1.0-dev.7")
        self.assertEqual(resolve(development, "amd64", "development")["suite"], "0.1.0-dev.7")
        with self.assertRaisesRegex(ValueError, "development release, not for production; a stable release was expected"):
            resolve(development, "amd64", "stable")
        with self.assertRaisesRegex(ValueError, "stable release; a development release was expected"):
            resolve(stable, "amd64", "development")
        # Renaming the channel alone does not carry a release over.
        for suite in ({**development, "channel": "stable"}, {**stable, "channel": "development"},
                      {**development, "candidate": stable["candidate"]}, {**development, "version": "1.0.0"},
                      {**development, "channel": ["stable"]}):
            with self.assertRaises(ValueError):
                resolve(suite, "amd64")
        for channel in ("development", "stable"):
            with self.assertRaisesRegex(ValueError, "without a known channel"):
                resolve(self.suite, "amd64", channel)

    def test_tag_rejected(self):
        self.suite["platforms"]["amd64"]["images"]["shell"] = "ghcr.io/fuzzypeanut/shell:latest"
        with self.assertRaises(ValueError):
            resolve(self.suite, "amd64")

    def test_bundle_inventory_and_metadata(self):
        plan = resolve(self.suite, "amd64")
        with tempfile.TemporaryDirectory() as directory:
            bundle = Path(directory)
            command = [sys.executable, Path(__file__).with_name("bundle.py"), bundle]
            for app in DEPENDENCIES:
                repository, digest = plan["images"][app].split("@")
                manifest = {"id": f"org.fuzzypeanut.{app}", "version": "1.0.0-dev.1",
                            "services": [{"image": {"repository": repository, "digest": digest}}]}
                (bundle / f"{app}.json").write_text(json.dumps(manifest))
            def run():
                return subprocess.run(command, input=json.dumps(plan), text=True, capture_output=True)
            result = run()
            self.assertEqual(result.returncode, 0, result.stderr)
            packages = [line.split("\t")[1] for line in result.stdout.splitlines()
                        if line.startswith("package\t")]
            self.assertEqual(packages, list(DEPENDENCIES))
            package = bundle / "files.json"
            wrong_release = json.loads(package.read_text())
            wrong_release["version"] = "1.0.0-dev.2"
            package.write_text(json.dumps(wrong_release))
            result = run()
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("does not match the suite plan for files", result.stderr)
            package.unlink()
            self.assertNotEqual(run().returncode, 0)

    def test_signed_bytes_and_modified_payload(self):
        openssl = lambda *args: subprocess.run(["openssl", *map(str, args)], check=True,
                                               capture_output=True)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            private, public, signature, manifest = (root / name for name in
                                                      ("key", "public", "sig", "suite"))
            manifest.write_text(json.dumps(self.suite))
            openssl("genpkey", "-algorithm", "ED25519", "-out", private)
            openssl("pkey", "-in", private, "-pubout", "-out", public)
            openssl("pkeyutl", "-sign", "-rawin", "-inkey", private,
                    "-in", manifest, "-out", signature)
            command = [sys.executable, Path(__file__).with_name("plan.py"),
                       manifest, signature, public, "amd64"]
            result = subprocess.run(command, check=True, capture_output=True)
            self.assertEqual(len(json.loads(result.stdout)["activation"]), 7)
            compose = subprocess.run(command + ["--format", "compose-images"], check=True, capture_output=True)
            services = json.loads(compose.stdout)["services"]
            self.assertEqual(services["app"], services["admin"])
            self.assertEqual(services["controller"], services["activator"])
            self.assertEqual(services["fp-auth"], services["admin-auth"])
            self.assertNotIn("storage", services)
            storage = subprocess.run(command + ["--format", "storage-images"], check=True, capture_output=True)
            self.assertEqual(json.loads(storage.stdout)["services"],
                             {"storage": {"image": self.suite["platforms"]["amd64"]["images"]["object-storage"]}})
            command += ["--prepare", root]
            first = subprocess.run(command, check=True, capture_output=True)
            self.assertEqual(json.loads(first.stdout)["state"], "prepared")
            saved = root / "verified-plan/plan.json"
            before = saved.stat().st_mtime_ns
            second = subprocess.run(command, check=True, capture_output=True)
            self.assertEqual(json.loads(second.stdout)["state"], "already-prepared")
            self.assertEqual(saved.stat().st_mtime_ns, before)
            openssl("genpkey", "-algorithm", "ED448", "-out", root / "wrong-key")
            openssl("pkey", "-in", root / "wrong-key", "-pubout", "-out", root / "wrong-public")
            bad_key = command.copy()
            bad_key[4] = root / "wrong-public"
            rejected = subprocess.run(bad_key, capture_output=True)
            self.assertIn(b"Expected an Ed25519 release key", rejected.stderr)
            manifest.write_bytes(manifest.read_bytes() + b" ")
            self.assertNotEqual(subprocess.run(command, capture_output=True).returncode, 0)


if __name__ == "__main__":
    unittest.main()
