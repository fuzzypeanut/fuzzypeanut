"""A local directory source for the one-click installation browser test (PRD 0031 increment 6).

Builds signed synthetic packages of `org.example.notes` (manifest, frontend asset and a one-layer OCI image), a
publisher key trusted for `org.example.notes`, and the source's signed index under the sources root. The deployment
controller is not part of this harness: `activate` is a TEST ADAPTER that records the running observation and the
activation the controller reports, so that the installed version, its revocation and the upgrade can be checked.
Enrollment, provisioning and the page opening are increments 3 and 4.
"""
import copy
from hashlib import sha256
import json
import os
from pathlib import Path
import subprocess
import time

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, NoEncryption, PrivateFormat, PublicFormat
from psycopg import connect

from module_fixture import encoded

PLUGIN = "org.example.notes"
PROVIDER = "org.example.search"
SOURCE = "household"
KEY_ID = "org.example.notes-release"
OCI_INDEX = "application/vnd.oci.image.index.v1+json"
OCI_IMAGE = "application/vnd.oci.image.manifest.v1+json"


def canonical(document):
    # ASCII and exact integers only, so sorted compact JSON is the JCS form.
    return json.dumps(document, separators=(",", ":"), sort_keys=True).encode("ascii")


class Package:
    def __init__(self, version, key, plugin=PLUGIN, name=None, renamed=None):
        self.blobs = {}
        self.version = version
        asset = self.put(f"export async function mount(container) {{ container.textContent = 'Notes {version}' }}".encode())
        layer = self.put(os.urandom(512), "application/vnd.oci.image.layer.v1.tar")
        config = self.put(canonical({"os": "linux", "architecture": "amd64", "config": {}}),
                          "application/vnd.oci.image.config.v1+json")
        image = self.put(canonical({"mediaType": OCI_IMAGE, "schemaVersion": 2, "config": config, "layers": [layer]}),
                         OCI_IMAGE)
        index = self.put(canonical({"mediaType": OCI_INDEX, "schemaVersion": 2,
                                    "manifests": [dict(image, platform={"os": "linux", "architecture": "amd64"})]}),
                         OCI_INDEX)
        # Every identifier sits under the plugin ID, as manifest validation requires.
        text = (Path("/contracts/fixtures/application.json").read_text().replace("Read calendars", "Read notes")
                .replace("org.fuzzypeanut.calendar", plugin).replace("calendar", plugin.rsplit(".", 1)[1]))
        if renamed:
            text = text.replace(f"{plugin}.read", f"{plugin}.{renamed}")
        manifest = json.loads(text)
        if renamed:
            manifest["permissions"]["definitions"][0]["replaces"] = [f"{plugin}.read"]
        manifest["id"], manifest["name"], manifest["version"] = plugin, "Notes", version
        manifest["publisher"] = "org.example"
        manifest["integrity"]["keyId"] = KEY_ID
        if name:
            manifest["permissions"]["definitions"][0]["name"] = name
        repository = "registry.example.org/notes/app"
        for service in manifest["services"]:
            service["storage"]["database"] = False
            service.pop("migration", None)
            service["image"] = {"repository": repository, "digest": index["digest"]}

        def bind(value):
            if isinstance(value, dict):
                if "path" in value and "digest" in value:
                    value["digest"] = asset["digest"]
                for item in value.values():
                    bind(item)
            elif isinstance(value, list):
                for item in value:
                    bind(item)
        bind(manifest)
        if plugin == PROVIDER:
            declaration = json.loads(Path("/contracts/fixtures/provider-declaration.json").read_text()
                                     .replace("org.fuzzypeanut.calendar", plugin))
            schema = self.put(canonical({"type": "object", "additionalProperties": False}))
            declaration["configurationSchema"]["digest"] = schema["digest"]
            manifest.update(name="Search", category="infrastructure-provider", providerDeclarations=[declaration])
        del manifest["integrity"]["signature"]
        manifest["integrity"]["signature"] = encoded(key.sign(canonical(manifest)))
        self.manifest = manifest
        entry = self.put(json.dumps(manifest).encode())
        self.entry = {"version": version, "manifest": entry, "revoked": False,
                      "images": [{"service": service["id"], "repository": repository,
                                  "index": {"digest": index["digest"], "size": index["size"]},
                                  "platforms": {"amd64": image["digest"]}} for service in manifest["services"]],
                      "frontend": [{"path": item["path"], "digest": asset["digest"], "size": asset["size"]}
                                   for item in manifest["frontend"]["assets"]]}

    def put(self, data, media=None):
        self.blobs[sha256(data).hexdigest()] = data
        descriptor = {"digest": "sha256:" + sha256(data).hexdigest(), "size": len(data)}
        if media:
            descriptor["mediaType"] = media
        return descriptor


def prepare(folder, admin, registry_url, sources_root):
    """Trusts the publisher, writes the first index and adds the source. Returns the harness commands."""
    publisher = Ed25519PrivateKey.generate()
    index_key = Ed25519PrivateKey.generate()
    (folder / "index.pem").write_bytes(index_key.private_bytes(Encoding.PEM, PrivateFormat.PKCS8, NoEncryption()))
    fingerprint = sha256(index_key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)).hexdigest()
    with connect(registry_url) as db:
        generation, trust = db.execute("SELECT generation,trust FROM registry_authority").fetchone()
    trust[KEY_ID] = {"publisher": "org.example", "namespace": "org.example", "status": "active",
                     "public_key": encoded(publisher.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw))}
    (folder / "source-trust.json").write_text(json.dumps(trust))
    admin("registry", "third", "catalog", "trust", str(generation), str(folder / "source-trust.json"))
    # PRD 0102: the second version gives its permission a short name.
    first, second = Package("1.0.0", publisher), Package("1.1.0", publisher, name="Open Notes")
    # The third calls the permission differently, so nobody has the new one by itself.
    third = Package("1.2.0", publisher, name="View Notes", renamed="view")
    # Signed by a key nobody trusts: its review is refused.
    forged = Package("1.0.0", Ed25519PrivateKey.generate(), plugin="org.example.forged")
    provider = Package("1.0.0", publisher, plugin=PROVIDER)
    directory = sources_root / SOURCE

    def write(packages, serial, revoked=()):
        (directory / "blobs" / "sha256").mkdir(parents=True, exist_ok=True)
        plugins = {}
        for package in packages:
            entry = dict(copy.deepcopy(package.entry), revoked=package.version in revoked
                         and package.manifest["id"] == PLUGIN)
            plugins.setdefault(package.manifest["id"], []).append(entry)
            for name, data in package.blobs.items():
                (directory / "blobs" / "sha256" / name).write_bytes(data)
        index = {"schemaVersion": "1.0.0",
                 "source": {"name": SOURCE, "serial": serial, "generatedAt": "2026-01-01T00:00:00Z",
                            "expiresAt": "2099-01-01T00:00:00Z"},
                 "signingKey": {"keyId": "household-index", "publicKey": "A" * 43}, "hosts": [],
                 "plugins": [{"id": plugin, "publisher": "org.example",
                              "name": {PLUGIN: "Notes", PROVIDER: "Search"}.get(plugin, "Forged notes"),
                              "versions": versions}
                             for plugin, versions in sorted(plugins.items())], "integrity": {}}
        (folder / "unsigned-index.json").write_text(json.dumps(index))
        signed = subprocess.run(["/app/fp-registry", "sign-index", str(folder / "unsigned-index.json"),
                                 str(folder / "index.pem")], capture_output=True, check=True).stdout
        (directory / "index.json").write_bytes(signed.strip())

    write([first, provider, forged], 1)
    admin("registry", "third", "catalog", "source", "add", SOURCE, f"file://{directory}/", fingerprint)

    def prepare_admission():
        # Supply the same publisher-signed fixture through the operator's staged artifact path.
        for name, data in provider.blobs.items():
            staged = folder / "source-blobs" / name
            if staged.exists():
                assert staged.read_bytes() == data
            else:
                staged.write_bytes(data)
        Path("/fixture-ready/provider-manifest.json").write_text(json.dumps(provider.manifest))
        # PRD 0066 S-2 and S-3: correctly signed, and refused for their settings.
        undeclared, withdrawn, personal = (copy.deepcopy(provider.manifest) for _ in range(3))
        del undeclared["settings"]
        withdrawn["registrations"]["routes"][0]["contract"]["path"] = "/contracts/plugin-configuration/v1.openapi.yaml"
        personal["settings"] = json.loads(Path("/contracts/fixtures/settings-declarations.json").read_text()
                                          .replace("org.fuzzypeanut.calendar", PROVIDER))
        for name, manifest in (("undeclared", undeclared), ("withdrawn", withdrawn), ("personal", personal)):
            del manifest["integrity"]["signature"]
            manifest["integrity"]["signature"] = encoded(publisher.sign(canonical(manifest)))
            Path(f"/fixture-ready/{name}-manifest.json").write_text(json.dumps(manifest))

    def publish_second():
        publish([first, second], 2)

    def publish_third():
        publish([first, second, third], 3)

    def publish(versions, serial):
        write([*versions, provider, forged], serial, revoked={"1.0.0"})
        # Harness marker: move the hourly refresh limit back instead of waiting an hour.
        with connect(registry_url) as db:
            db.execute("UPDATE registry_source_refresh SET requested_at=requested_at - interval '2 hours'")

    def activate():
        # TEST ADAPTER (not the deployment controller), as module_fixture.py does for the Shell install.
        with connect(registry_url) as db:
            request, fence = db.execute("""SELECT s.request_id::text,f.nonce::text FROM registry_source_install s
                JOIN registry_execution_fence f ON f.organization=s.organization AND f.request_id=s.request_id::text
                WHERE s.organization='org-household' AND s.state='approved' ORDER BY s.created_at DESC LIMIT 1""").fetchone()
        # As the controller does in an upgrade, report the end of the earlier release's workloads first.
        clean(keep=request)
        with connect(registry_url) as db:
            db.execute("INSERT INTO registry_execution_observation (organization,request_id,target,state) "
                       "VALUES ('org-household',%s,'compose','running')", (request,))
            public = db.execute("SELECT public_key FROM registry_controller_key WHERE issuer='fixture-activator' "
                                "AND organization='org-household'").fetchone()[0]
            assert db.execute("SELECT registry_activate_runtime('org-household',%s,%s,'compose','fixture-activator',"
                              "'default',%s,%s)", (request, fence, public, int(time.time()) + 5)).fetchone()[0]
        # Until Authorization knows of the new release, an answer about earlier access is refused with a conflict (PRD 0102).
        deadline = time.monotonic() + 30
        with connect(registry_url, autocommit=True) as db:
            while db.execute("SELECT EXISTS (SELECT FROM registry_permission_event WHERE delivered_at IS NULL)").fetchone()[0]:
                assert time.monotonic() < deadline, "the Registry did not report the release to Authorization"
                time.sleep(0.1)

    def clean(keep=None):
        # TEST ADAPTER: the controller reports that no workload of the plugin remains.
        with connect(registry_url) as db:
            executions = db.execute("""SELECT i.request_id,f.nonce::text FROM registry_intent i
                JOIN registry_execution_fence f USING (organization,request_id)
                WHERE i.organization='org-household' AND i.plugin=%s AND i.request_id IS DISTINCT FROM %s
                AND NOT EXISTS (SELECT FROM registry_execution_observation o WHERE o.organization=i.organization
                    AND o.request_id=i.request_id AND o.state='cleaned')""", (PLUGIN, keep)).fetchall()
        for request, fence in executions:
            admin("registry", "third", "catalog", "observe-execution", "org-household", request, fence, "compose", "cleaned")

    def unstaged():
        """What a refused confirmation must not have touched."""
        with connect(registry_url) as db:
            return db.execute("""SELECT (SELECT count(*) FROM registry_source_install),
                (SELECT count(*) FROM registry_fetch_job), (SELECT count(*) FROM registry_candidate
                WHERE plugin LIKE 'org.example.notes%%')""").fetchone()

    return publish_second, activate, unstaged, prepare_admission, clean, publish_third
