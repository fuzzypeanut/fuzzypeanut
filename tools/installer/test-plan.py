import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from plan import CORE, DEPENDENCIES, INFRASTRUCTURE, resolve


class SuitePlan(unittest.TestCase):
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

    def test_tag_rejected(self):
        self.suite["platforms"]["amd64"]["images"]["shell"] = "ghcr.io/fuzzypeanut/shell:latest"
        with self.assertRaises(ValueError):
            resolve(self.suite, "amd64")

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
