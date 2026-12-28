"""Source fetching against real services (PRD 0031 increment 2): `fp-registry watch-fetches` and the `catalog source`
commands with PostgreSQL, the fixture HTTPS static source (sources_server.py), a pinned OCI Distribution registry and
local directories. Run by run-sources.sh: `sources.py https` with the sources network, then `sources.py offline`
with only the PostgreSQL network. source_install.py imports its helpers with the phase `install`.
"""
import base64
import copy
import hashlib
import json
import os
import signal
import socket
import ssl
import subprocess
import sys
import time
import urllib.parse
import urllib.request
import uuid
from pathlib import Path

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, NoEncryption, PrivateFormat, PublicFormat
from psycopg import connect

REGISTRY = "/app/fp-registry"
WORK = Path("/work")
STORE = WORK / "packages"
SOURCES = WORK / "sources"
SERVED = Path("/srv")
RECORDS = Path("/records/requests.jsonl")
FIXTURES = Path("/contracts/fixtures")
CA = "/hosts/ca.crt"
PHASE = sys.argv[1]
OCI_INDEX = "application/vnd.oci.image.index.v1+json"
OCI_IMAGE = "application/vnd.oci.image.manifest.v1+json"

urls = {}
for role in ("migration", "runtime"):
    credential = Path(f"/fixture/first-{role}").read_text().strip()
    urls[role] = f"postgresql://fp_registry_{role}:{credential}@postgres/fp_registry?sslrootcert=/fixture/ca.crt"
    (WORK / f"{role}-url").write_text(urls[role])
ENVIRONMENT = {
    role: dict(os.environ, FP_DATABASE_URL_FILE=str(WORK / f"{role}-url"), FP_SOURCES_ROOT=str(SOURCES),
               FP_SOURCES_CA_FILE=CA, FP_REGISTRY_PACKAGE_BLOBS=str(STORE))
    for role in urls
}


def run(*arguments, error=None, role="migration"):
    result = subprocess.run([REGISTRY, *map(str, arguments)], capture_output=True, text=True, env=ENVIRONMENT[role])
    assert result.returncode == int(error is not None), (arguments, result.stdout, result.stderr)
    if error is not None:
        assert result.stderr.strip().splitlines()[-1] == error, (arguments, result.stderr)
        return None
    return json.loads(result.stdout) if result.stdout.strip() else None


def catalog(*arguments, error=None):
    return run("catalog", *arguments, error=error)


def encoded(value):
    return base64.urlsafe_b64encode(value).rstrip(b"=").decode("ascii")


def sha(data):
    return hashlib.sha256(data).hexdigest()


def canonical(document):
    # The fixtures hold only ASCII and exactly representable integers, so sorted compact JSON is their JCS form.
    return json.dumps(document, separators=(",", ":"), sort_keys=True).encode("ascii")


class Fetcher:
    """`watch-fetches` as the Registry runtime role, in this container's network namespace."""

    def __init__(self):
        self.process = None

    def start(self):
        log = open(WORK / "fetcher.log", "a")
        self.process = subprocess.Popen([REGISTRY, "watch-fetches"], env=ENVIRONMENT["runtime"], stdout=log, stderr=log)

    def kill(self):
        self.process.send_signal(signal.SIGKILL)
        self.process.wait()

    def stop(self):
        if self.process and self.process.poll() is None:
            self.process.terminate()
            self.process.wait()


def store_files():
    return sorted(path.name for path in STORE.iterdir() if not path.name.startswith("."))


def incoming():
    return sorted(path.name for path in STORE.iterdir() if path.name.startswith(".incoming."))


def candidates():
    with connect(urls["migration"]) as db:
        return {row[0] for row in db.execute("SELECT digest FROM registry_candidate")}


PUBLISHER = Ed25519PrivateKey.generate()
OTHER_PUBLISHER = Ed25519PrivateKey.generate()
BOUND_PUBLISHER = Ed25519PrivateKey.generate()
INDEX_KEY = Ed25519PrivateKey.generate()
INDEX_KEY_FILE = WORK / f"index-{PHASE}.pem"
INDEX_KEY_FILE.write_bytes(INDEX_KEY.private_bytes(Encoding.PEM, PrivateFormat.PKCS8, NoEncryption()))
FINGERPRINT = sha(INDEX_KEY.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw))
# Sources serve third-party plugins here: the contract fixture moves from the first-party namespace to org.example.
TEMPLATE = json.loads((FIXTURES / "application.json").read_text().replace("org.fuzzypeanut", "org.example"))
KEY_ID = TEMPLATE["integrity"]["keyId"]


def trust_entry(key, namespace=None):
    return {"publisher": TEMPLATE["publisher"], "namespace": namespace or TEMPLATE["publisher"], "status": "active",
            "public_key": encoded(key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw))}


class Package:
    """One signed plugin version: its manifest, every blob it needs and its index entry."""

    def __init__(self, version, *, repository="registry.example.org/fixture/app", key=PUBLISHER, layer_size=4096,
                 plugin=None, mutate=None):
        self.blobs = {}
        self.image_blobs = []
        self.version = version
        asset = self.put(f"frontend and contract bytes for {version}".encode())
        layer = self.put(os.urandom(layer_size), media="application/vnd.oci.image.layer.v1.tar")
        config = self.put(canonical({"os": "linux", "architecture": "amd64", "config": {}}),
                          media="application/vnd.oci.image.config.v1+json")
        image = self.put(canonical({"mediaType": OCI_IMAGE, "schemaVersion": 2, "config": config, "layers": [layer]}),
                         media=OCI_IMAGE)
        child = dict(image, platform={"os": "linux", "architecture": "amd64"})
        index = self.put(canonical({"mediaType": OCI_INDEX, "schemaVersion": 2, "manifests": [child]}), media=OCI_INDEX)
        self.layer, self.asset, self.image_index = sha(self.blobs_by_digest(layer)), asset, index
        self.image_blobs = [layer, config, image, index]
        manifest = copy.deepcopy(TEMPLATE)
        if plugin:
            manifest = json.loads(json.dumps(manifest).replace(TEMPLATE["id"], plugin))
        manifest["version"] = version

        def bind(value):
            if isinstance(value, dict):
                if "path" in value and "digest" in value:
                    value["digest"] = asset["digest"]
                for child_value in value.values():
                    bind(child_value)
            elif isinstance(value, list):
                for child_value in value:
                    bind(child_value)

        bind(manifest)
        for service in manifest["services"]:
            service["image"] = {"repository": repository, "digest": index["digest"]}
        if mutate:
            mutate(manifest)
        del manifest["integrity"]["signature"]
        manifest["integrity"]["signature"] = encoded(key.sign(canonical(manifest)))
        self.manifest = manifest
        self.manifest_bytes = json.dumps(manifest).encode()
        manifest_entry = self.put(self.manifest_bytes)
        unsigned = copy.deepcopy(manifest)
        del unsigned["integrity"]["signature"]
        self.candidate = "sha256:" + sha(canonical(unsigned))
        self.entry = {
            "version": version, "manifest": manifest_entry, "revoked": False,
            "images": [{"service": service["id"], "repository": repository,
                        "index": {"digest": index["digest"], "size": index["size"]},
                        "platforms": {"amd64": image["digest"]}} for service in manifest["services"]],
            "frontend": [{"path": item["path"], "digest": asset["digest"], "size": asset["size"]}
                         for item in manifest["frontend"]["assets"]],
        }

    def put(self, data, media=None):
        self.blobs[sha(data)] = data
        descriptor = {"digest": "sha256:" + sha(data), "size": len(data)}
        if media:
            descriptor["mediaType"] = media
        return descriptor

    def blobs_by_digest(self, descriptor):
        return self.blobs[descriptor["digest"].removeprefix("sha256:")]

    def needed(self):
        """The blobs a staged package leaves in the store (not the manifest document itself)."""
        return {hex_ for hex_ in self.blobs if hex_ != sha(self.manifest_bytes)}


def write_source(directory, packages, *, serial=1, hosts=(), expires="2099-01-01T00:00:00Z", blobs=True,
                 image_blobs=True, revoked=(), plugin=None):
    directory.mkdir(parents=True, exist_ok=True)
    (directory / "blobs" / "sha256").mkdir(parents=True, exist_ok=True)
    entries = []
    for package in packages:
        entry = copy.deepcopy(package.entry)
        if package.version in revoked:
            entry["revoked"] = True
        entries.append(entry)
        if blobs:
            for hex_, data in package.blobs.items():
                if image_blobs or hex_ not in {item["digest"].removeprefix("sha256:") for item in package.image_blobs}:
                    (directory / "blobs" / "sha256" / hex_).write_bytes(data)
    index = {
        "schemaVersion": "1.0.0",
        "source": {"name": "fixture", "serial": serial, "generatedAt": "2026-01-01T00:00:00Z", "expiresAt": expires},
        "signingKey": {"keyId": "fixture-index", "publicKey": "A" * 43},
        "hosts": list(hosts),
        "plugins": [{"id": plugin or TEMPLATE["id"], "publisher": TEMPLATE["publisher"], "name": "Fixture",
                     "versions": entries}],
        "integrity": {},
    }
    unsigned = WORK / "unsigned-index.json"
    unsigned.write_text(json.dumps(index))
    signed = subprocess.run([REGISTRY, "sign-index", unsigned, INDEX_KEY_FILE], capture_output=True, check=True).stdout
    (directory / "index.json").write_bytes(signed.strip())


def blob_path(directory, hex_):
    return directory / "blobs" / "sha256" / hex_


def wait_job(source, plugin, version, request, architecture="amd64", timeout=150):
    deadline = time.time() + timeout
    while time.time() < deadline:
        state = catalog("source-fetch", source, plugin, version, architecture, request)
        if state["state"] in ("staged", "refused"):
            return state
        time.sleep(0.5)
    raise AssertionError(f"job {request} did not finish: {state}\n{(WORK / 'fetcher.log').read_text()}")


fetches = []


def fetch(source, package, *, plugin=None, error=None, code=None):
    """Requests a fetch and waits for it. A refusal must leave no new file in the store and no candidate."""
    plugin = plugin or TEMPLATE["id"]
    request = str(uuid.uuid4())
    fetches.append(request)
    before_files, before_candidates = store_files(), candidates()
    if error:
        catalog("source-fetch", source, plugin, package.version, "amd64", request, error=error)
        state = None
    else:
        queued = catalog("source-fetch", source, plugin, package.version, "amd64", request)
        assert queued["state"] in ("queued", "fetching", "staged"), queued
        state = wait_job(source, plugin, package.version, request)
        if code is None:
            assert state["state"] == "staged" and state["candidate"] == package.candidate, state
            assert package.needed() <= set(store_files())
            assert package.candidate in candidates()
        else:
            assert (state["state"], state["code"]) == ("refused", code), state
    if error or code:
        assert store_files() == before_files, (code or error, set(store_files()) - set(before_files))
        assert candidates() == before_candidates
    assert incoming() == [], incoming()
    assert not [path for path in STORE.rglob("*.partial")]
    return state


def add_source(name, url, *, private=True):
    catalog("source", "add", name, url, FINGERPRINT, *(["--private"] if private else []))


counter = iter(range(1, 1000))


def version():
    return f"1.2.{next(counter)}-{PHASE}"


fetcher = Fetcher()
try:
    catalog("migrate")
    catalog("migrate")
    if PHASE == "https":
        trust = WORK / "trust.json"
        # The second key is trusted only for the org.example.calendar namespace.
        trust.write_text(json.dumps({KEY_ID: trust_entry(PUBLISHER),
                                     "org.example.bound-key": trust_entry(BOUND_PUBLISHER, "org.example.calendar")}))
        # A lost installer marker may replay part or all of initial key admission.
        admitted = WORK / "bootstrap.pem"
        admitted.write_bytes(Ed25519PrivateKey.generate().public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo))
        different = WORK / "different.pem"
        different.write_bytes(Ed25519PrivateKey.generate().public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo))
        for action in ("admit", "admit-activator", "admit-gateway", "admit-admin"):
            issuer = "bootstrap-" + action
            admission = ("controller-key", action, issuer, "org-a", "default", admitted)
            catalog(*admission)
            catalog(*admission, "--resume")
            catalog(*admission, error="CONTROLLER_KEY_CONFLICT")
            catalog(*admission[:-1], different, "--resume", error="CONTROLLER_KEY_CONFLICT")
            other = "admit-gateway" if action == "admit" else "admit"
            catalog("controller-key", other, *admission[2:], "--resume", error="CONTROLLER_KEY_CONFLICT")
            catalog("controller-key", "withdraw", issuer, "org-a", "default")
            catalog(*admission, "--resume", error="CONTROLLER_KEY_CONFLICT")
            catalog(*admission[:-2], "new", admitted, "--resume", error="CONTROLLER_KEY_CONFLICT")
        assert catalog("trust", 0, trust, "--resume") == {"trustGeneration": 1}
        assert catalog("trust", 0, trust, "--resume") == {"trustGeneration": 1}
        catalog("trust", 0, trust, error="STALE_GENERATION")
        other_trust = WORK / "different-trust.json"
        other_trust.write_text("{}")
        catalog("trust", 0, other_trust, "--resume", error="STALE_GENERATION")
        assert catalog("trust-generation") == {"trustGeneration": 1, "trust": json.loads(Path(trust).read_text())}
        print("PASS exact initial trust and controller key replay, role and material conflicts, permanent withdrawal")
        # The runtime role reaches sources only through the fetcher's functions.
        with connect(urls["runtime"]) as db:
            for table in ("registry_source", "registry_source_index", "registry_fetch_job"):
                try:
                    db.execute(f"SELECT 1 FROM {table}")
                    raise AssertionError(f"runtime role read {table}")
                except Exception as error:  # psycopg.errors.InsufficientPrivilege
                    assert "permission denied" in str(error), error
                    db.rollback()
        print("PASS runtime role has no direct access to source tables")

        catalog("source", "add", "plain", "http://static.test/main/", FINGERPRINT, error="INVALID_SOURCE")
        catalog("source", "add", "outside", "file:///etc/", FINGERPRINT, error="INVALID_SOURCE")
        catalog("source", "add", "badkey", "https://static.test/main/", "ABC", error="INVALID_REQUEST")
        print("PASS source locations and fingerprints are validated")

        main = Package(version())
        write_source(SERVED / "main", [main])
        add_source("main", "https://static.test/main/")
        add_source("main", "https://static.test/main/")
        catalog("source", "add", "main", "https://static.test/other/", FINGERPRINT, error="SOURCE_CONFLICT")
        catalog("source-fetch", "main", TEMPLATE["id"], main.version, "amd64", str(uuid.uuid4()), error="SOURCE_UNAVAILABLE")
        refreshed = catalog("source", "refresh", "main")
        assert refreshed["serial"] == 1 and refreshed["expired"] is False, refreshed
        listed = {item["name"]: item for item in catalog("source", "list")["sources"]}
        assert listed["main"]["serial"] == 1 and listed["main"]["enabled"] and listed["main"]["privateNetwork"]
        fetcher.start()
        staged = fetch("main", main)
        request = fetches[-1]
        assert catalog("source-fetch", "main", TEMPLATE["id"], main.version, "amd64", request) == staged
        catalog("source-fetch", "main", TEMPLATE["id"], main.version, "arm64", request, error="IDEMPOTENCY_CONFLICT")
        with connect(urls["migration"]) as db:
            row = db.execute("SELECT plugin,workloads FROM registry_candidate WHERE digest=%s", (main.candidate,)).fetchone()
            assert row[0] == TEMPLATE["id"] and set(row[1]) == {service["id"] for service in main.manifest["services"]}
            assert db.execute("SELECT count(*) FROM registry_journal WHERE action='source-stage'").fetchone()[0] == 1
        catalog("stage", WORK / "staged-manifest.json", STORE, "amd64", error="MANIFEST_UNAVAILABLE")
        (WORK / "staged-manifest.json").write_bytes(main.manifest_bytes)
        assert catalog("stage", WORK / "staged-manifest.json", STORE, "amd64")["candidate"] == main.candidate
        print("PASS static HTTPS source: refresh, fetch, verify, atomic staging and the same candidate as catalog stage")

        # Acceptance 2: refusals, each leaving no file under a digest, no candidate and no job directory.
        def tampered(name, damage, code, **package_options):
            package = Package(version(), **package_options)
            write_source(SERVED / name, [package])
            damage(package, SERVED / name)
            add_source(name, f"https://static.test/{name}/")
            catalog("source", "refresh", name)
            fetch(name, package, code=code)

        def flip(path):
            data = bytearray(path.read_bytes())
            data[len(data) // 2] ^= 1
            path.write_bytes(bytes(data))

        tampered("bad-manifest", lambda package, base: flip(blob_path(base, sha(package.manifest_bytes))), "ARTIFACT_MISMATCH")
        tampered("bad-image", lambda package, base: flip(blob_path(base, package.layer)), "ARTIFACT_MISMATCH")
        tampered("bad-asset", lambda package, base: flip(blob_path(base, package.asset["digest"][7:])), "ARTIFACT_MISMATCH")
        tampered("big-image", lambda package, base: blob_path(base, package.layer).write_bytes(
            package.blobs[package.layer] + b"x"), "ARTIFACT_TOO_LARGE")
        tampered("forged", lambda *_: None, "SIGNATURE_INVALID", key=OTHER_PUBLISHER)
        tampered("unknown-publisher", lambda *_: None, "PUBLISHER_UNTRUSTED", key=OTHER_PUBLISHER,
                 mutate=lambda manifest: manifest["integrity"].__setitem__("keyId", "org.example.unknown-key"))

        def outside_namespace(manifest):
            manifest["permissions"]["definitions"][0]["id"] = "org.another.calendar.read"
        tampered("namespace", lambda *_: None, "NAMESPACE_VIOLATION", mutate=outside_namespace)
        # A trusted key used outside the namespace it is bound to.
        bound = Package(version(), plugin="org.example.other", key=BOUND_PUBLISHER,
                        mutate=lambda manifest: manifest["integrity"].__setitem__("keyId", "org.example.bound-key"))
        write_source(SERVED / "bound", [bound], plugin="org.example.other")
        add_source("bound", "https://static.test/bound/")
        catalog("source", "refresh", "bound")
        fetch("bound", bound, plugin="org.example.other", code="PUBLISHER_UNTRUSTED")
        print("PASS tampered manifest, image and asset, oversized image, forged signature, unknown publisher, "
              "declaration outside the namespace and key outside its namespace binding refused")

        revoked = Package(version())
        other = Package(version())
        write_source(SERVED / "revoked", [revoked, other], revoked=(revoked.version,))
        add_source("revoked", "https://static.test/revoked/")
        catalog("source", "refresh", "revoked")
        fetch("revoked", revoked, error="VERSION_REVOKED")
        fetch("revoked", Package("9.9.9"), error="VERSION_UNKNOWN")
        before = store_files()
        catalog("source-fetch", "revoked", TEMPLATE["id"], other.version, "arm64", str(uuid.uuid4()), error="WORKLOAD_POLICY")
        assert store_files() == before
        print("PASS revoked, unknown and unsupported-architecture versions refused before any job")

        # Index refusals keep the last verified index.
        def index_refused(name, url, code, prepare=None, private=True):
            if prepare:
                prepare()
            add_source(name, url, private=private)
            catalog("source", "refresh", name, error=code)
            with connect(urls["migration"]) as db:
                assert db.execute("SELECT count(*) FROM registry_source_index WHERE source=%s", (name,)).fetchone()[0] == 0

        def tampered_index():
            write_source(SERVED / "bad-index", [Package(version())])
            path = SERVED / "bad-index" / "index.json"
            path.write_text(path.read_text().replace('"serial":1', '"serial":2'))
        index_refused("bad-index", "https://static.test/bad-index/", "INDEX_SIGNATURE_INVALID", tampered_index)

        def oversized_index():
            (SERVED / "big-index").mkdir(parents=True, exist_ok=True)
            (SERVED / "big-index" / "index.json").write_bytes(b" " * (4 * 1024 * 1024 + 1))
        index_refused("big-index", "https://static.test/big-index/", "INDEX_TOO_LARGE", oversized_index)
        index_refused("expired", "https://static.test/expired/", "INDEX_EXPIRED",
                      lambda: write_source(SERVED / "expired", [Package(version())], expires="2026-01-02T00:00:00Z"))
        index_refused("moved", "https://static.test/moved/main/", "SOURCE_HOST_DENIED")
        index_refused("public", "https://public.test/main/", "SOURCE_HOST_DENIED", private=False)
        index_refused("missing", "https://unknown.test/main/", "SOURCE_UNAVAILABLE")
        rollback = SERVED / "main" / "index.json"
        saved = rollback.read_bytes()
        write_source(SERVED / "main", [main], serial=3)
        assert catalog("source", "refresh", "main")["serial"] == 3
        write_source(SERVED / "main", [main], serial=2)
        catalog("source", "refresh", "main", error="INDEX_ROLLBACK")
        rollback.write_bytes(saved)
        print("PASS tampered, oversized, expired HTTPS, redirected, private-address and rolled-back indexes refused")

        # Redirects: only to hosts the index signs, at most three.
        allowed = Package(version())
        write_source(SERVED / "viacdn", [allowed], hosts=["cdn.test"])
        add_source("viacdn", "https://static.test/cdn/viacdn/")
        catalog("source", "refresh", "viacdn")
        fetch("viacdn", allowed)
        unlisted = Package(version())
        write_source(SERVED / "viaevil", [unlisted], hosts=["cdn.test"])
        add_source("viaevil", "https://static.test/evil/viaevil/")
        catalog("source", "refresh", "viaevil")
        fetch("viaevil", unlisted, code="SOURCE_HOST_DENIED")
        three = Package(version())
        write_source(SERVED / "three", [three])
        add_source("three", "https://static.test/r3/three/")
        catalog("source", "refresh", "three")
        fetch("three", three)
        four = Package(version())
        write_source(SERVED / "four", [four])
        add_source("four", "https://static.test/r4/four/")
        catalog("source", "refresh", "four")
        fetch("four", four, code="SOURCE_HOST_DENIED")
        print("PASS redirects to signed hosts followed, unlisted host and fourth redirect refused")

        # OCI Distribution: image blobs only in the registry named by the index.
        tls = ssl.create_default_context(cafile=CA)

        def push(package, name="fixture/app"):
            for descriptor in package.image_blobs:
                data = package.blobs_by_digest(descriptor)
                media = descriptor.get("mediaType")
                if media in (OCI_IMAGE, OCI_INDEX):
                    request = urllib.request.Request(f"https://oci.test/v2/{name}/manifests/{descriptor['digest']}",
                                                     data=data, method="PUT", headers={"Content-Type": media})
                else:
                    start = urllib.request.Request(f"https://oci.test/v2/{name}/blobs/uploads/", data=b"", method="POST")
                    with urllib.request.urlopen(start, context=tls, timeout=10) as response:
                        location = response.headers["Location"]
                    separator = "&" if "?" in location else "?"
                    target = location if location.startswith("https://") else f"https://oci.test{location}"
                    request = urllib.request.Request(f"{target}{separator}digest={descriptor['digest']}", data=data,
                                                     method="PUT", headers={"Content-Type": "application/octet-stream"})
                with urllib.request.urlopen(request, context=tls, timeout=10) as response:
                    assert response.status == 201, response.status

        for attempt in range(60):
            try:
                urllib.request.urlopen("https://oci.test/v2/", context=tls, timeout=2)
                break
            except OSError:
                time.sleep(1)
        oci = Package(version(), repository="oci.test/fixture/app")
        push(oci)
        write_source(SERVED / "oci", [oci], image_blobs=False)
        add_source("oci", "https://static.test/oci/")
        catalog("source", "refresh", "oci")
        fetch("oci", oci)
        token = Package(version(), repository="token-oci.test/fixture/app")
        (SERVED / "token-registry").mkdir(exist_ok=True)
        for descriptor in token.image_blobs:
            (SERVED / "token-registry" / descriptor["digest"][7:]).write_bytes(token.blobs_by_digest(descriptor))
        write_source(SERVED / "token", [token], image_blobs=False)
        add_source("token", "https://static.test/token/")
        catalog("source", "refresh", "token")
        fetch("token", token)
        print("PASS OCI Distribution by digest and an anonymous bearer-token registry")

        # Acceptance 4 (fetch half): kill the fetcher mid-blob, restart, and the job resumes and completes.
        large = Package(version(), layer_size=8 * 1024 * 1024)
        write_source(SERVED / "large", [large])
        (SERVED / "_slow").write_text(large.layer + "\n")
        add_source("large", "https://static.test/large/")
        catalog("source", "refresh", "large")
        request = str(uuid.uuid4())
        fetches.append(request)
        catalog("source-fetch", "large", TEMPLATE["id"], large.version, "amd64", request)
        partial = STORE / f".incoming.fetch-{request}" / f"{large.layer}.partial"
        deadline = time.time() + 60
        while not (partial.exists() and partial.stat().st_size > 1024 * 1024):
            assert time.time() < deadline, (WORK / "fetcher.log").read_text()
            time.sleep(0.1)
        fetcher.kill()
        interrupted = partial.stat().st_size
        assert large.layer not in store_files()
        assert catalog("source-fetch", "large", TEMPLATE["id"], large.version, "amd64", request)["state"] == "fetching"
        (SERVED / "_slow").write_text("")
        fetcher.start()
        state = wait_job("large", TEMPLATE["id"], large.version, request)
        assert state["state"] == "staged" and state["candidate"] == large.candidate, state
        assert state["bytesDone"] == state["bytesTotal"] > 8 * 1024 * 1024, state
        assert hashlib.sha256((STORE / large.layer).read_bytes()).hexdigest() == large.layer
        assert incoming() == [] and not list(STORE.rglob("*.partial"))
        ranges = [header[1] for entry in map(json.loads, RECORDS.read_text().splitlines())
                  if entry["path"].endswith(large.layer) for header in entry["headers"] if header[0] == "range"]
        assert ranges and ranges[-1] == f"bytes={interrupted}-", (ranges, interrupted)
        print(f"PASS fetcher killed after {interrupted} bytes resumed with {ranges[-1]} and completed")

        # Source administration.
        catalog("source", "disable", "main")
        catalog("source-fetch", "main", TEMPLATE["id"], main.version, "amd64", str(uuid.uuid4()), error="SOURCE_DISABLED")
        catalog("source", "refresh", "main", error="SOURCE_DISABLED")
        catalog("source", "enable", "main")
        catalog("source", "remove", "viaevil")
        catalog("source", "remove", "viaevil", error="SOURCE_UNKNOWN")
        assert "viaevil" not in {item["name"] for item in catalog("source", "list")["sources"]}
        print("PASS sources disabled, enabled and removed")

        # Acceptance 5: what the sources saw.
        records = [json.loads(line) for line in RECORDS.read_text().splitlines()]
        assert records
        allowed_headers = {"host", "user-agent", "accept", "range", "authorization"}
        for entry in records:
            names = [name for name, _ in entry["headers"]]
            assert set(names) <= allowed_headers and len(names) == len(set(names)), entry
            assert dict(entry["headers"])["user-agent"] == "FuzzyPeanut", entry
            if "authorization" in names:
                assert entry["host"] == "token-oci.test" and dict(entry["headers"])["authorization"] == "Bearer fixture-token"
            if "?" in entry["path"]:
                assert entry["path"].startswith("/token?"), entry
                query = urllib.parse.parse_qs(entry["path"].split("?", 1)[1])
                assert set(query) == {"service", "scope"}, entry
        captured = RECORDS.read_text()
        with connect(urls["migration"]) as db:
            roles = [row[0] for row in db.execute("SELECT DISTINCT created_by FROM registry_fetch_job")]
        identifiers = fetches + roles + [socket.gethostname(), "fp_registry", "owner-development", "fp-app", "fp-admin"]
        for identifier in identifiers:
            assert identifier not in captured, identifier
        print(f"PASS {len(records)} captured requests carry only allowed headers and no identifiers or cookies")
    elif PHASE == "offline":
        # Acceptance 7: no route to any network but PostgreSQL. A local directory source still installs.
        try:
            socket.getaddrinfo("static.test", 443)
            raise AssertionError("the offline runner resolved a fixture host")
        except socket.gaierror:
            pass
        # Trust changes only append, so this phase's publisher key is added under its own key ID.
        with connect(urls["migration"]) as db:
            current = db.execute("SELECT generation,trust FROM registry_authority").fetchone()
        key_id = "org.example.offline-key"
        trust = dict(current[1], **{key_id: trust_entry(PUBLISHER)})
        (WORK / "trust-offline.json").write_text(json.dumps(trust))
        catalog("trust", current[0], WORK / "trust-offline.json")
        catalog("trust", 0, WORK / "trust-offline.json", "--resume", error="STALE_GENERATION")
        offline = Package(version(), mutate=lambda manifest: manifest["integrity"].__setitem__("keyId", key_id))
        write_source(SOURCES / "offline", [offline])
        add_source("offline", "file:///work/sources/offline/", private=False)
        assert catalog("source", "refresh", "offline")["expired"] is False
        fetcher.start()
        fetch("offline", offline)
        stale = Package(version(), mutate=lambda manifest: manifest["integrity"].__setitem__("keyId", key_id))
        write_source(SOURCES / "stale", [stale], expires="2026-01-02T00:00:00Z")
        add_source("stale", "file:///work/sources/stale/", private=False)
        refreshed = catalog("source", "refresh", "stale")
        assert refreshed["expired"] is True and refreshed["warning"] == "INDEX_EXPIRED", refreshed
        assert {item["name"]: item for item in catalog("source", "list")["sources"]}["stale"]["expired"] is True
        fetch("stale", stale)
        catalog("source", "add", "escape", "file:///work/sources/../packages/", FINGERPRINT, error="INVALID_SOURCE")
        print("PASS offline: local directory source staged, expired local index accepted with a warning")
finally:
    fetcher.stop()
