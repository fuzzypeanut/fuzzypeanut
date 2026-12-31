"""Exercise the registry executable against the published local manifest contract."""
import base64
import copy
import hashlib
import json
import os
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import resource
from statistics import median
import subprocess
import time
import tempfile

def unique_members(pairs):
    obj = dict(pairs)
    assert len(obj) == len(pairs), "duplicate member in published fixture"
    return obj


FIXTURES = Path("/contracts/fixtures")
REGISTRY = "/app/fp-registry"


def run(*arguments, error=None, environment=None):
    result = subprocess.run([REGISTRY, *map(str, arguments)], capture_output=True, text=True,
                            env=environment)
    assert result.returncode == int(error is not None), (arguments, result.stdout, result.stderr)
    assert result.stderr.strip() == (error or ""), (arguments, result.stderr)
    return result.stdout


for name in ("application", "connector", "ui-extension"):
    run("validate-local", FIXTURES / f"{name}.json")
print("PASS three canonical manifest shapes")

with tempfile.TemporaryDirectory() as directory:
    root = Path(directory)
    original = json.loads((FIXTURES / "application.json").read_text())

    def put(name, document):
        path = root / name
        path.write_text(json.dumps(document))
        return path

    for data in (b'{"outer":{"id":1,"id":2}}', b'{"a":9007199254740992}', b'\xef\xbb\xbf{}'):
        path = root / "invalid.json"
        path.write_bytes(data)
        run("validate-local", path, error="INVALID_JSON")
    path.write_bytes(b" " * (256 * 1024 + 1))
    run("validate-local", path, error="MANIFEST_TOO_LARGE")
    print("PASS duplicate nested members, out-of-range integers, BOM and byte limit")

    bad = copy.deepcopy(original)
    bad["services"].append(copy.deepcopy(bad["services"][0]))
    bad["services"][-1]["port"] += 1
    run("validate-local", put("duplicate", bad), error="DUPLICATE_ID")
    bad = copy.deepcopy(original)
    bad["permissions"]["definitions"][0]["id"] = "org.another.calendar.read"
    run("validate-local", put("namespace", bad), error="NAMESPACE_VIOLATION")
    bad = copy.deepcopy(original)
    bad["registrations"]["routes"][0]["service"] = "missing"
    run("validate-local", put("reference", bad), error="REFERENCE_UNKNOWN")
    bad = copy.deepcopy(original)
    route = copy.deepcopy(bad["registrations"]["routes"][0])
    route.update(id="another", methods=["HEAD"])
    bad["registrations"]["routes"].append(route)
    run("validate-local", put("overlap", bad), error="ROUTE_CONFLICT")
    bad["registrations"]["routes"][-1]["methods"] = ["POST"]
    run("validate-local", put("different-methods", bad))
    # A route nested beneath another of the same plugin resolves by the longest prefix (PRD 0047).
    bad["registrations"]["routes"][-1].update(prefix=route["prefix"] + "/nested", methods=["HEAD"])
    run("validate-local", put("nested", bad))
    print("PASS duplicate identifiers, namespace ownership, unknown workloads, implicit HEAD conflicts and nested routes")

    provider = copy.deepcopy(original)
    provider["category"] = "infrastructure-provider"
    declaration = json.loads((FIXTURES / "provider-declaration.json").read_text(),
                             object_pairs_hook=unique_members)
    provider["providerDeclarations"] = [declaration]
    run("validate-local", put("provider", provider))
    incompatible = copy.deepcopy(provider)
    incompatible["providerDeclarations"][0]["contractRange"] = ">=2.0.0 <3.0.0"
    run("validate-local", put("provider-wrong-range", incompatible), error="CONTRACT_MISMATCH")
    declaration["unsupportedFeatures"] = declaration["supportedFeatures"]
    run("validate-local", put("provider-conflict", provider), error="CONTRACT_MISMATCH")
    tool = copy.deepcopy(original)
    declaration = json.loads((FIXTURES / "ai-tool-declaration.json").read_text(), object_pairs_hook=unique_members)
    tool["registrations"]["aiTools"] = [declaration]
    run("validate-local", put("tool", tool))
    declaration["permissions"] = ["org.fuzzypeanut.calendar.unrequested"]
    run("validate-local", put("tool-undeclared-permission", tool), error="REFERENCE_UNKNOWN")
    print("PASS provider declaration with disjoint features and AI tool route/permission references")


    connector = json.loads((FIXTURES / "connector.json").read_text())
    connector = json.loads(json.dumps(connector).replace(connector["id"], "org.example.integration"))
    package = copy.deepcopy(connector)
    package["dependencies"] = [{"id": original["id"], "range": "=1.2.3-rc.1", "optional": False}]
    vendor = put("connector", package)
    calendar = put("calendar", original)
    resolved = json.loads(run("resolve-dependencies", vendor, calendar))
    assert resolved["order"] == [original["id"], connector["id"]]
    run("resolve-dependencies", vendor, error="DEPENDENCY_MISSING")
    original["dependencies"] = [{"id": connector["id"], "range": connector["version"], "optional": False}]
    run("resolve-dependencies", vendor, put("calendar", original), error="DEPENDENCY_CYCLE")
    original["dependencies"][0]["optional"] = True
    resolved = json.loads(run("resolve-dependencies", vendor, put("calendar", original)))
    assert resolved["optional_unavailable"] == {original["id"]: [connector["id"]]}
    print("PASS dependency-before-consumer ordering, missing required package, cycle and optional cycle suppression")

with tempfile.TemporaryDirectory() as tmp:
    file = Path(tmp) / "navigation.json"
    app = json.loads((FIXTURES / "application.json").read_text())
    navigation = {"version": "1.0.0", "parent": "org.fuzzypeanut.files"}
    app["registrations"]["navigation"] = navigation
    file.write_text(json.dumps(app))
    run("validate-local", file)
    assert json.loads(run("resolve-dependencies", file))["order"] == [app["id"]]
    for version, parent, error in [
        ("2.0.0", "org.fuzzypeanut.files", "INVALID_MANIFEST"),
        ("1.0.0", "Files", "INVALID_MANIFEST"),
        ("1.0.0", app["id"], "INVALID_NAVIGATION_PARENT"),
    ]:
        navigation.update(version=version, parent=parent)
        file.write_text(json.dumps(app))
        run("validate-local", file, error=error)
    print("PASS optional navigation declaration version, parent format, self-reference and no dependency implication")

run("version-matches", "=1.2.3+first", "1.2.3+second")
run("version-matches", ">=1.2.3-rc.1 <2.0.0", "1.2.3-rc.2")
run("version-matches", ">=1.2.3-rc.1 <2.0.0", "1.2.4-rc.2", error="VERSION_INCOMPATIBLE")
run("version-matches", "^1.2.3", "1.2.3", error="INVALID_VERSION_RANGE")
print("PASS full SemVer comparators, build metadata and prerelease policy")

# The fixture has only ASCII keys/values and exactly representable integers.
# Python's sorted compact serialization therefore supplies independent JCS bytes.
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat


def encoded(value):
    return base64.urlsafe_b64encode(value).rstrip(b"=").decode("ascii")


with tempfile.TemporaryDirectory() as tmp:
    folder = Path(tmp)
    package = folder / "manifest.json"
    trust_path = folder / "trust.json"
    manifest = json.loads((FIXTURES / "application.json").read_text())
    key_id = manifest["integrity"]["keyId"]
    del manifest["integrity"]["signature"]
    canonical = json.dumps(manifest, separators=(",", ":"), sort_keys=True).encode("ascii")
    key = Ed25519PrivateKey.generate()
    manifest["integrity"]["signature"] = encoded(key.sign(canonical))
    package.write_text(json.dumps(manifest, indent=2))
    entry = {
        "publisher": manifest["publisher"],
        "namespace": manifest["publisher"],
        "status": "active",
        "public_key": encoded(key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)),
    }
    trust_path.write_text(json.dumps({key_id: entry}))
    digest = "sha256:" + hashlib.sha256(canonical).hexdigest()
    assert run("verify-signature", package, trust_path).strip() == digest
    manifest["name"] += " changed"
    package.write_text(json.dumps(manifest))
    run("verify-signature", package, trust_path, error="SIGNATURE_INVALID")
    manifest["name"] = manifest["name"].removesuffix(" changed")
    package.write_text(json.dumps(manifest))
    entry["status"] = "revoked"
    trust_path.write_text(json.dumps({key_id: entry}))
    run("verify-signature", package, trust_path, error="PUBLISHER_UNTRUSTED")
    entry["status"] = "active"
    entry["namespace"] = "org.fuzzy"
    trust_path.write_text(json.dumps({key_id: entry}))
    run("verify-signature", package, trust_path, error="PUBLISHER_UNTRUSTED")

    blobs = folder / "blobs"
    blobs.mkdir()

    def stage(content):
        digest = hashlib.sha256(content).hexdigest()
        (blobs / digest).write_bytes(content)
        return {"digest": "sha256:" + digest, "size": len(content)}

    def stage_json(value):
        return stage(json.dumps(value).encode("utf-8"))

    static = stage(b"fixture selected frontend and contract bytes")
    layer = stage(b"fixture layer bytes")
    config = stage_json({"os": "linux", "architecture": "amd64"})
    oci_type = "application/vnd.oci.image.manifest.v1+json"
    image = stage_json({"mediaType": oci_type, "schemaVersion": 2, "config": config, "layers": [layer]})
    index = stage_json({"mediaType": "application/vnd.oci.image.index.v1+json", "schemaVersion": 2,
        "manifests": [{"mediaType": oci_type, **image, "platform": {"os": "linux", "architecture": "amd64"}}]})

    def bind(value):
        if isinstance(value, dict):
            if "path" in value and "digest" in value:
                value["digest"] = static["digest"]
            for child in value.values():
                bind(child)
        elif isinstance(value, list):
            for child in value:
                bind(child)

    if os.environ.get("FP_TEST_GATEWAY") == "1":
        manifest["registrations"]["routes"][0]["methods"].append("PATCH")
    optional_route = copy.deepcopy(manifest["registrations"]["routes"][0])
    optional_route.update(id="maintain", methods=["POST"], permission=f"{manifest['id']}.maintain")
    manifest["permissions"]["requests"].append({"id": optional_route["permission"], "optional": True})
    manifest["registrations"]["routes"].append(optional_route)
    bind(manifest)
    for service in manifest["services"]:
        service["image"]["digest"] = index["digest"]
    # The first service writes to the organization audit log (PRD 0031 Q2).
    manifest["services"][0]["audit"] = True
    manifest["registrations"]["navigation"] = {"version": "1.0.0", "parent": "org.fuzzypeanut.files"}
    del manifest["integrity"]["signature"]
    canonical = json.dumps(manifest, separators=(",", ":"), sort_keys=True).encode("ascii")
    manifest["integrity"]["signature"] = encoded(key.sign(canonical))
    package.write_text(json.dumps(manifest))
    entry["namespace"] = manifest["publisher"]
    trust_path.write_text(json.dumps({key_id: entry}))
    run("verify-package", package, trust_path, blobs, "amd64")
    strict = folder / "declared-package.json"
    for fields in [None,[],json.loads((FIXTURES / "settings-declarations.json").read_text())]:
        declared = copy.deepcopy(manifest)
        del declared["settings"]
        if fields is not None: declared["settings"] = fields
        del declared["integrity"]["signature"]
        declared["integrity"]["signature"] = encoded(key.sign(
            json.dumps(declared, separators=(",", ":"), sort_keys=True).encode("ascii")))
        strict.write_text(json.dumps(declared))
        run("verify-package", strict, trust_path, blobs, "amd64",
            error=None if fields is not None else "SETTINGS_DECLARATION_REQUIRED")
    print("PASS admission refuses a signed package without a settings declaration and accepts empty and populated ones")
    if os.environ.get("FP_TEST_CATALOG") == "1":
        connections = {}
        for role in ("migration", "runtime"):
            credential = Path(f"/fixture/first-{role}").read_text().strip()
            url = folder / f"{role}-url"
            url.write_text(f"postgresql://fp_registry_{role}:{credential}@postgres/fp_registry?sslrootcert=/fixture/ca.crt")
            connections[role] = dict(os.environ, FP_DATABASE_URL_FILE=str(url), FP_REGISTRY_PACKAGE_BLOBS=str(blobs))

        def catalog(*args, error=None, role="migration"):
            result = run("catalog", *args, environment=connections[role], error=error)
            return json.loads(result) if result else None

        invalid_ca = folder / "untrusted-url"
        valid_url = Path(connections["migration"]["FP_DATABASE_URL_FILE"]).read_text()
        invalid_ca.write_text(valid_url.replace("/fixture/ca.crt", "/fixture/untrusted.crt"))
        run("catalog", "migrate", error="CATALOG_UNAVAILABLE",
            environment=dict(os.environ, FP_DATABASE_URL_FILE=str(invalid_ca)))
        catalog("migrate")
        catalog("migrate")
        assert catalog("trust", 0, trust_path) == {"trustGeneration": 1}
        assert catalog("stage", package, blobs, "amd64", role="runtime", error="CATALOG_UNAVAILABLE") is None
        candidate = catalog("stage", package, blobs, "amd64")["candidate"]
        assert catalog("stage", package, blobs, "amd64")["candidate"] == candidate

        # Every variant is signed and refers to the same verified OCI bytes.
        for case, (language, sdk_range, expected) in enumerate((
            ("typescript", "=0.1.2", None),
            ("typescript", ">=0.1.2 <0.2.0", None),
            ("typescript", ">=0.1.3 <0.2.0", "SDK_INCOMPATIBLE"),
            ("typescript", ">=0.0.1 <0.1.0", "SDK_INCOMPATIBLE"),
            ("typescript", ">=99.0.0 <100.0.0", "SDK_INCOMPATIBLE"),
            ("rust", ">=0.1.0 <0.2.0", None),
            ("rust", ">=0.1.2 <0.2.0", None),
            ("rust", ">=0.1.3 <0.2.0", "SDK_INCOMPATIBLE"),
            ("python", "=0.1.2", None),
            ("python", "=0.0.9", "SDK_INCOMPATIBLE"),
        )):
            variant = copy.deepcopy(manifest)
            variant["version"] = f"12.0.{case}"
            variant["sdks"][language] = sdk_range
            del variant["integrity"]["signature"]
            payload = json.dumps(variant, separators=(",", ":"), sort_keys=True).encode("ascii")
            variant["integrity"]["signature"] = encoded(key.sign(payload))
            path = folder / "sdk-variant.json"
            path.write_text(json.dumps(variant))
            catalog("stage", path, blobs, "amd64", error=expected)
        print("PASS signed SDK compatibility ranges rejected at admission before intent")
        # The manifest contract says that the platform range is not compared. Change both together.
        variant = copy.deepcopy(manifest)
        variant["version"], variant["platform"] = "12.1.0", ">=99.0.0 <100.0.0"
        del variant["integrity"]["signature"]
        variant["integrity"]["signature"] = encoded(key.sign(
            json.dumps(variant, separators=(",", ":"), sort_keys=True).encode("ascii")))
        path.write_text(json.dumps(variant))
        catalog("stage", path, blobs, "amd64")
        print("PASS a platform range is signed but not compared, as the manifest contract says")
        replacement = copy.deepcopy(manifest)
        replacement["version"] = replacement["version"].split("+", 1)[0] + "+replacement"
        del replacement["integrity"]["signature"]
        replacement_bytes = json.dumps(replacement, separators=(",", ":"), sort_keys=True).encode("ascii")
        replacement["integrity"]["signature"] = encoded(key.sign(replacement_bytes))
        replacement_file = folder / "replacement.json"
        replacement_file.write_text(json.dumps(replacement))
        catalog("stage", replacement_file, blobs, "amd64", error="VERSION_CONFLICT")
        layer_file = blobs / layer["digest"].split(":", 1)[1]
        layer_bytes = layer_file.read_bytes()
        layer_file.write_bytes(b"replaced staging bytes")
        catalog("stage", package, blobs, "amd64", error="ARTIFACT_MISMATCH")
        layer_file.write_bytes(layer_bytes)
        assert catalog("stage", package, blobs, "arm64", error="WORKLOAD_POLICY") is None
        approval = folder / "approval.json"
        approval.write_text(json.dumps({"grants": [], "frontend": True}))
        if os.environ.get("FP_TEST_RELEASE_CHANGE") == "1":
            from release_change import verify_release_change

            verify_release_change(folder, manifest, key, encoded, blobs, catalog, valid_url)
        catalog("approve", "org-a", candidate, "amd64", 0, approval, error="GRANT_REQUIRED")
        approval.write_text(json.dumps({"grants": [manifest["permissions"]["requests"][0]["id"]], "frontend": True}))
        catalog("approve", "org-a", candidate, "amd64", 1, approval, error="STALE_GENERATION")
        assert catalog("approve", "org-a", candidate, "amd64", 0, approval)["generation"] == 1
        catalog("intent", "org-b", candidate, "amd64", 0, "request", error="GRANT_REQUIRED")

        def attempt(request):
            result = subprocess.run([REGISTRY, "catalog", "intent", "org-a", candidate, "amd64", "1", request],
                                    env=connections["migration"], capture_output=True, text=True)
            return (request, result.returncode, result.stdout or result.stderr.strip())

        with ThreadPoolExecutor(max_workers=2) as pool:
            outcomes = list(pool.map(attempt, ["first", "second"]))
        assert sorted(result[1] for result in outcomes) == [0, 1]
        assert next(result[2] for result in outcomes if result[1]) == "OPERATION_CONFLICT"
        request, _, output = next(result for result in outcomes if result[1] == 0)
        snapshot = json.loads(output)
        assert snapshot["state"] == "pending" and snapshot["candidate"] == candidate
        assert snapshot["workloads"]["api"].endswith("@" + image["digest"])
        # The workload runs the approved platform manifest; the signed index digest travels with it.
        assert snapshot["workloadIndexes"] == {service["id"]: index["digest"] for service in manifest["services"]}
        assert snapshot["workloadAudit"] == {manifest["services"][0]["id"]: True}
        assert snapshot["workloadServices"] == {}
        assert snapshot["executionPlans"] == {service["id"]: service["resources"]
                                               for service in manifest["services"]}
        for field, projected in (("secretRefs", "workloadSecrets"), ("egressProfiles", "workloadEgress")):
            assert snapshot[projected] == {service["id"]: service[field] for service in manifest["services"]
                                     if service.get(field)}
        assert snapshot["routingPlans"] == [{
            "pluginId": manifest["id"],
            "routeId": manifest["registrations"]["routes"][0]["id"],
            "prefix": manifest["registrations"]["routes"][0]["prefix"],
            "methods": ["GET", "HEAD"] + (["PATCH"] if os.environ.get("FP_TEST_GATEWAY") == "1" else []),
            "destinationId": "api",
            "permission": manifest["permissions"]["requests"][0]["id"],
        }]
        print("PASS signed logical routing plan inherits HEAD and excludes the ungranted optional route")
        assert catalog("intent", "org-a", candidate, "amd64", 1, request) == snapshot
        assert catalog("inspect-intent", "org-a", request) == snapshot
        layer_file = blobs / layer["digest"].split(":", 1)[1]
        layer_bytes = layer_file.read_bytes()
        layer_file.write_bytes(b"bytes replaced after package staging")
        catalog("prepare-execution", "org-a", request, blobs, error="ARTIFACT_MISMATCH")
        layer_file.write_bytes(layer_bytes)
        with ThreadPoolExecutor(max_workers=2) as pool:
            preparations = list(pool.map(lambda _: catalog("prepare-execution", "org-a", request, blobs),
                                         range(2)))
        assert preparations[0] == preparations[1]
        fence = preparations[0]["fence"]
        assert preparations[0]["intent"] == snapshot
        assert catalog("inspect-execution", "org-a", request, fence) == snapshot
        if os.environ.get("FP_TEST_HANDOFF") == "1":
            import ssl
            from urllib.error import HTTPError, URLError
            from urllib.request import Request, urlopen

            controller = Ed25519PrivateKey.generate()
            controller_public = folder / "controller.pem"
            controller_public.write_bytes(controller.public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo))
            catalog("controller-key", "admit", "controller", "org-a", "key-1", controller_public)
            server = subprocess.Popen([REGISTRY, "serve-handoff"],
                                      env=dict(connections["runtime"], FP_REGISTRY_LISTEN="127.0.0.1:8443"))
            tls = ssl.create_default_context(cafile="/fixture/ca.crt")

            def token(**changes):
                now = int(time.time())
                fields = {"iss":"controller", "sub":"controller", "aud":"fp.registry",
                          "scope":"registry:inspect-execution", "org":"org-a",
                          "request":request, "fence":fence, "iat":now, "exp":now+5, **changes}
                header = {"alg":"EdDSA","typ":"JWT","kid":"key-1"}
                data = ".".join(encoded(json.dumps(value).encode()) for value in (header, fields))
                return data + "." + encoded(controller.sign(data.encode()))

            def inspect(proof=None, org="org-a", nonce=fence, operation="inspect"):
                headers = {"Content-Type":"application/json"}
                if proof:
                    headers["Authorization"] = "Bearer " + proof
                body = json.dumps({"organization":org,"request":request,"fence":nonce}).encode()
                url = f"https://localhost:8443/internal/v1/registry/execution/{operation}"
                try:
                    with urlopen(Request(url, headers=headers, data=body), context=tls, timeout=2) as response:
                        return response.status, json.load(response)
                except HTTPError as response:
                    return response.code, json.load(response)

            try:
                for _ in range(60):
                    assert server.poll() is None
                    try:
                        assert inspect()[0] == 403
                        break
                    except URLError:
                        time.sleep(.05)
                else:
                    raise AssertionError("private registry listener unavailable")
                assert inspect(token()) == (200, snapshot)
                if os.environ.get("FP_TEST_HANDOFF_CLIENT") == "1":
                    from cryptography.hazmat.primitives.serialization import NoEncryption, PrivateFormat

                    private = folder / "controller.key"
                    private.write_bytes(controller.private_bytes(Encoding.DER, PrivateFormat.PKCS8, NoEncryption()))
                    client_env = dict(os.environ, FP_REGISTRY_ORIGIN="https://localhost:8443",
                                      FP_REGISTRY_CA_FILE="/fixture/ca.crt", FP_CONTROLLER_ISSUER="controller",
                                      FP_CONTROLLER_KEY_ID="key-1", FP_CONTROLLER_PRIVATE_KEY_FILE=str(private))

                    def call_client():
                        return subprocess.run(["/app/fp-deployment-controller", "inspect-handoff", "org-a", request, fence],
                                              env=client_env, capture_output=True, text=True)

                    result = call_client()
                    assert result.returncode == 0, result.stderr
                    assert json.loads(result.stdout) == snapshot
                    print("PASS Rust controller client verified the pinned TLS authority and exact current handoff")

                submission = "submitted/compose"

                def submit(proof):
                    return inspect(proof, operation=submission)

                assert submit(token())[0] == 403
                assert submit(token(scope="registry:submit-execution:kubernetes"))[0] == 403
                assert inspect(token(scope="registry:submit-execution:compose"))[0] == 403
                assert submit(token(scope="registry:submit-execution:compose", fence="foreign"))[0] == 403
                from psycopg import connect as connect_database
                with ThreadPoolExecutor(max_workers=2) as pool:
                    reports = list(pool.map(lambda _: submit(token(scope="registry:submit-execution:compose")),
                                            range(2)))
                assert reports == [(200, {"target": "compose", "state": "submitted"})] * 2
                with connect_database(valid_url) as db:
                    assert db.execute("SELECT state FROM registry_execution_observation "
                                      "WHERE organization=%s AND request_id=%s AND target='compose'",
                                      ("org-a", request)).fetchall() == [("submitted",)]
                    assert db.execute("SELECT count(*) FROM registry_journal WHERE action='submit-execution' "
                                      "AND subject=%s AND operator='controller'", (f"org-a/{request}/compose",)).fetchone() == (1,)
                    assert db.execute("SELECT count(*) FROM registry_active WHERE organization='org-a'").fetchone() == (0,)
                def report_running(proof):
                    return inspect(proof, operation="running/kubernetes")

                assert report_running(token(scope="registry:observe-running:compose"))[0] == 403
                assert report_running(token(scope="registry:submit-execution:kubernetes"))[0] == 403
                for _ in range(2):
                    assert report_running(token(scope="registry:observe-running:kubernetes")) == (
                        200, {"target": "kubernetes", "state": "running"})
                with connect_database(valid_url) as db:
                    assert db.execute("SELECT state FROM registry_execution_observation "
                                      "WHERE organization=%s AND request_id=%s AND target='kubernetes'",
                                      ("org-a", request)).fetchall() == [("running",)]
                    assert db.execute("SELECT count(*) FROM registry_journal "
                                      "WHERE action='observe-runtime-running'").fetchone() == (1,)
                cleanup_scope = "registry:observe-cleaned:kubernetes"
                assert inspect(token(scope=cleanup_scope), operation="cleaned/kubernetes")[0] == 403
                if os.environ.get("FP_TEST_READINESS") == "1":
                    from workload_readiness import verify

                    _, state = inspect(token(scope="registry:inspect-execution:compose"),
                                       operation="inspect/compose")
                    verify(folder, tls, client_env, request, fence, state["workloadIdentities"], catalog, valid_url)
                    if os.environ.get("FP_GATEWAY_WITHDRAW") in ("publisher", "approval"):
                        # The deliberate terminal withdrawal invalidates subsequent current-fence fixtures.
                        raise SystemExit(0)
                catalog("observe-execution", "org-a", request, fence, "kubernetes", "quarantined")
                for _ in range(2):
                    assert inspect(token(scope=cleanup_scope), operation="cleaned/kubernetes") == (
                        200, {"target": "kubernetes", "state": "cleaned"})
                with connect_database(valid_url) as db:
                    assert db.execute("SELECT count(*) FROM registry_journal "
                                      "WHERE action='observe-runtime-cleaned'").fetchone() == (1,)
                print("PASS cleanup reports require a stale or quarantined fence and replay idempotently")
                assert report_running(token(scope="registry:observe-running:kubernetes"))[0] == 403
                print("PASS running observation scope, idempotency and terminal-state rejection")
                terminal = inspect(token(scope="registry:submit-execution:kubernetes"),
                                   operation="submitted/kubernetes")
                assert terminal[0] == 403
                assert inspect(token(scope="registry:inspect-execution:kubernetes"),
                               operation="inspect/kubernetes")[0] == 403
                assert inspect(token(), operation="inspect/compose")[0] == 403
                status, targeted = inspect(token(scope="registry:inspect-execution:compose"),
                                            operation="inspect/compose")
                expected = {}
                for service, artifact in snapshot["workloads"].items():
                    parts = ("fp.workload.v1", "org-a", request, fence, "compose", service, candidate, artifact)
                    expected[service] = "fp.workload." + hashlib.sha256("\0".join(parts).encode()).hexdigest()
                assert (status, targeted) == (200, {**snapshot, "workloadIdentities":expected})
                print("PASS workload identifiers bind the exact target, fence, service, candidate and image")
                print("PASS scoped concurrent reports persisted one submission, denied terminal replay and left activation empty")
                assert inspect(token(aud="fp.identity"))[0] == 403
                assert inspect(token(fence="another-fence"))[0] == 403
                assert inspect(token(fence="another-fence"), nonce="another-fence")[0] == 403
                from psycopg import connect as connect_database
                with connect_database(valid_url) as db:
                    db.execute("LOCK TABLE registry_controller_key IN ACCESS EXCLUSIVE MODE")
                    degraded = time.monotonic()
                    assert inspect(token())[0] == 503
                    print(f"PASS unavailable controller authority failed closed in {time.monotonic()-degraded:.3f}s")
                # More requests than the pool has connections, each with a statement that fails after its request ended.
                with connect_database(valid_url) as db:
                    db.execute("LOCK TABLE registry_execution_observation IN ACCESS EXCLUSIVE MODE")
                    given_up = lambda: inspect(token(scope="registry:submit-execution:compose"), operation="submitted/compose")[0]
                    for _ in range(12):
                        assert given_up() == 503
                        time.sleep(0.5)
                time.sleep(3)
                assert [inspect(token())[0] for _ in range(6)] == [200]*6
                # One connection is enough for that. All four of the pool wait at the table at the same time.
                with connect_database(valid_url) as db, connect_database(valid_url, autocommit=True) as watcher, \
                        ThreadPoolExecutor(max_workers=8) as pool:
                    db.execute("LOCK TABLE registry_execution_observation IN ACCESS EXCLUSIVE MODE")
                    requests, waiting = [pool.submit(given_up) for _ in range(8)], 0
                    while not all(sent.done() for sent in requests):
                        waiting = max(waiting, watcher.execute(
                            "SELECT count(DISTINCT pid) FROM pg_locks WHERE NOT granted "
                            "AND relation='registry_execution_observation'::regclass").fetchone()[0])
                        time.sleep(0.05)
                assert waiting == 4, f"{waiting} of 4 connections are left"
                time.sleep(3)
                print("PASS the Registry kept all its connections after requests that gave up on a blocked database")
                assert inspect(token()) == (200, snapshot)
                assert inspect(token(org="org-b"), org="org-b")[0] == 403
                assert inspect(token(exp=int(time.time()) - 1))[0] == 403
                proof = token()
                report = token(scope="registry:submit-execution:compose")
                started = time.monotonic()
                catalog("controller-key", "withdraw", "controller", "org-a", "key-1")
                assert inspect(proof)[0] == 403
                assert submit(report)[0] == 403
                if os.environ.get("FP_TEST_HANDOFF_CLIENT") == "1":
                    result = call_client()
                    assert result.returncode != 0 and result.stderr.strip() == "HANDOFF_DENIED"
                elapsed = time.monotonic() - started
                assert elapsed < 5
                catalog("controller-key", "admit", "controller", "org-a", "key-2", controller_public,
                        error="CONTROLLER_KEY_CONFLICT")
                print(f"PASS authenticated TLS handoff, scope negatives and permanent controller key withdrawal in {elapsed:.3f}s")
            finally:
                server.terminate()
                server.wait(timeout=5)

        catalog("inspect-execution", "org-b", request, fence, error="EXECUTION_FENCE_INVALID")
        catalog("inspect-execution", "org-a", request, "unknown", error="EXECUTION_FENCE_INVALID")
        check = ("observe-execution", "org-a", request, fence, "compose")
        catalog(*check, "running", role="runtime", error="CATALOG_UNAVAILABLE")
        with ThreadPoolExecutor(max_workers=2) as pool:
            observations = list(pool.map(lambda _: catalog(*check, "running"), range(2)))
        assert observations == [{"target":"compose","state":"running"}]*2

        from psycopg import connect

        consumer = json.loads(json.dumps(manifest).replace("org.fuzzypeanut.calendar", "org.fuzzypeanut.reports"))
        capability = manifest["capabilities"]["provided"][0]["id"]
        consumer["capabilities"]["consumed"][0].update(id=capability, optional=False)
        del consumer["integrity"]["signature"]
        message = json.dumps(consumer, separators=(",", ":"), sort_keys=True).encode("ascii")
        consumer["integrity"]["signature"] = encoded(key.sign(message))
        consumer_path = folder / "consumer.json"
        consumer_path.write_text(json.dumps(consumer))
        consumer_digest = catalog("stage", consumer_path, blobs, "amd64")["candidate"]
        approval.write_text(json.dumps({"grants": [consumer["permissions"]["requests"][0]["id"]], "frontend": True}))
        assert catalog("approve", "org-cap", consumer_digest, "amd64", 0, approval)["generation"] == 1
        catalog("intent", "org-cap", consumer_digest, "amd64", 1, "cap", error="DEPENDENCY_MISSING")

        # Seed a separate already-active provider as input to the capability binding case.
        url = Path(connections["migration"]["FP_DATABASE_URL_FILE"]).read_text()
        approval.write_text(json.dumps({"grants": [manifest["permissions"]["requests"][0]["id"]], "frontend": True}))
        assert catalog("approve", "org-cap", candidate, "amd64", 1, approval)["generation"] == 2
        catalog("intent", "org-cap", candidate, "amd64", 2, "cap-provider")
        provider_fence = catalog("prepare-execution", "org-cap", "cap-provider", blobs)["fence"]
        catalog("observe-execution", "org-cap", "cap-provider", provider_fence, "compose", "running")
        fixture_activator = folder / "fixture-activator.pub"
        fixture_activator.write_bytes(Ed25519PrivateKey.generate().public_key().public_bytes(
            Encoding.PEM, PublicFormat.SubjectPublicKeyInfo))
        catalog("controller-key", "admit-activator", "fixture-provider", "org-cap", "fixture-key", fixture_activator)
        with connect(url) as db:
            db.execute("INSERT INTO registry_active VALUES (%s,%s,%s,%s)",
                       ("org-cap", manifest["id"], candidate, "amd64"))
            db.execute("INSERT INTO registry_runtime_activation (organization,plugin,request_id,target,activator,key_id) "
                       "VALUES (%s,%s,'cap-provider','compose','fixture-provider','fixture-key')",
                       ("org-cap", manifest["id"]))
        capability_intent = catalog("intent", "org-cap", consumer_digest, "amd64", 2, "cap")
        assert capability_intent["bindings"][capability]["candidate"] == candidate
        approval.write_text(json.dumps({"grants": [manifest["permissions"]["requests"][0]["id"]], "frontend": True}))

        # Use signed packages and the actual eligible-activation projection. As in the required-binding case
        # above, runtime observations are staged as fixtures so this conformance test needs no workload adapter.
        def signed_candidate(name, package):
            package = copy.deepcopy(package)
            del package["integrity"]["signature"]
            message = json.dumps(package, separators=(",", ":"), sort_keys=True).encode("ascii")
            package["integrity"]["signature"] = encoded(key.sign(message))
            path = folder / f"{name}.json"
            path.write_text(json.dumps(package))
            return catalog("stage", path, blobs, "amd64")["candidate"]

        # A signed upgrade makes an ungranted permission mandatory. The existing
        # approval and the live provider must survive a refused preflight.
        expanded = copy.deepcopy(manifest)
        expanded["version"] = "13.0.0"
        expanded["permissions"]["requests"][-1]["optional"] = False
        expanded_digest = signed_candidate("expanded-access", expanded)
        preflight = ("check-replacement", "org-cap", manifest["id"], expanded_digest, "amd64")
        catalog(*preflight, 1, error="STALE_GENERATION")
        catalog(*preflight, 2, error="GRANT_REQUIRED")
        assert catalog("generation", "org-cap")["generation"] == 2
        assert catalog("inspect-intent", "org-cap", "cap")["bindings"][capability]["candidate"] == candidate
        print("PASS a signed replacement requesting a new mandatory grant is refused before withdrawal")

        # PRD 0055: a release that declares an input its predecessor did not needs that exact input approved.
        listed = copy.deepcopy(manifest)
        listed["version"] = "13.1.0"
        listed["services"][0]["egressProfiles"] = [*listed["services"][0].get("egressProfiles", []), "new-profile"]
        listed_digest = signed_candidate("new-input", listed)
        field = lambda name: {value for service in manifest["services"] for value in service.get(name, [])}
        approval.write_text(json.dumps({"grants": [item["id"] for item in manifest["permissions"]["requests"]], "frontend": True,
            "inputs": {"egress": {name: name for name in field("egressProfiles")},
                       "secrets": {name: "generated" if name in field("generatedSecrets") else "operator"
                                   for name in field("secretRefs")}}}))
        assert catalog("approve", "org-inputs", candidate, "amd64", 0, approval)["generation"] == 1
        preflight = ("check-replacement", "org-inputs", manifest["id"], listed_digest, "amd64", 1)
        named = f"{manifest['id']}:egress:new-profile\nINPUTS_UNAPPROVED"
        catalog(*preflight, error=named)
        catalog(*preflight, '["egress:other-profile"]', error=named)
        catalog(*preflight, "not JSON", error="INVALID_REQUEST")
        assert catalog(*preflight, '["egress:new-profile"]')["candidate"] == listed_digest
        assert catalog("generation", "org-inputs")["generation"] == 1
        print("PASS a signed replacement declaring a new input is refused without its exact approval")

        optional_consumer = copy.deepcopy(consumer)
        optional_consumer["version"] = "1.0.1"
        optional_consumer["capabilities"]["consumed"][0]["optional"] = True
        optional_digest = signed_candidate("optional-consumer", optional_consumer)
        org = "org-live-optional"
        catalog("controller-key", "admit-activator", "fixture-provider", org, "fixture-key", fixture_activator)

        def prepare_optional(name, package, digest, generation):
            approval.write_text(json.dumps({"grants":[package["permissions"]["requests"][0]["id"]],"frontend":True}))
            revision = catalog("approve", org, digest, "amd64", generation, approval)["generation"]
            plan = catalog("intent", org, digest, "amd64", revision, name)
            fence = catalog("prepare-execution", org, name, blobs)["fence"]
            catalog("observe-execution", org, name, fence, "compose", "running")
            return revision, plan

        def fixture_activate(name, package, digest):
            with connect(url) as db:
                db.execute("INSERT INTO registry_active VALUES (%s,%s,%s,'amd64')", (org,package["id"],digest))
                db.execute("INSERT INTO registry_runtime_activation (organization,plugin,request_id,target,activator,key_id) "
                           "VALUES (%s,%s,%s,'compose','fixture-provider','fixture-key')", (org,package["id"],name))

        def discovered():
            return catalog("optional-capabilities", org)

        revision, plan = prepare_optional("consumer", optional_consumer, optional_digest, 0)
        assert plan["bindings"] == {}
        fixture_activate("consumer", optional_consumer, optional_digest)
        assert discovered()["diagnostics"][0]["status"] == "unavailable"
        revision, _ = prepare_optional("provider", manifest, candidate, revision)
        assert discovered()["bindings"] == []
        fixture_activate("provider", manifest, candidate)
        expected = discovered()
        assert expected["bindings"][0]["candidate"] == candidate
        assert expected["bindings"][0]["consumerCandidate"] == optional_digest
        with ThreadPoolExecutor(max_workers=4) as pool:
            assert list(pool.map(lambda _: discovered(), range(8))) == [expected]*8
        revision = catalog("revoke-approval", org, manifest["id"], revision)["generation"]
        assert discovered()["bindings"] == []
        with connect(url) as db:
            db.execute("DELETE FROM registry_active WHERE organization=%s AND plugin=%s", (org,manifest["id"]))
        # A compatible signed implementation can replace the old one only after
        # approval and activation. The optional consumer stays at the same fence.
        compatible = copy.deepcopy(manifest)
        compatible["version"] = "1.7.1"
        compatible["category"] = "infrastructure-provider"
        del compatible["registrations"]["navigation"]
        declaration = json.loads((FIXTURES / "provider-declaration.json").read_text())
        compatible["providerDeclarations"] = [declaration]
        bind(compatible)
        new_image = stage_json({"mediaType": oci_type, "schemaVersion": 2, "config": config,
                                "layers": [stage(b"replacement provider layer")]})
        new_index = stage_json({"mediaType": "application/vnd.oci.image.index.v1+json", "schemaVersion": 2,
                                "manifests": [{"mediaType": oci_type, **new_image,
                                               "platform": {"os": "linux", "architecture": "amd64"}}]})
        for service in compatible["services"]:
            service["image"]["digest"] = new_index["digest"]
        compatible_digest = signed_candidate("compatible-provider", compatible)
        assert discovered()["bindings"] == []
        revision, _ = prepare_optional("compatible-provider", compatible, compatible_digest, revision)
        assert discovered()["bindings"] == []
        fixture_activate("compatible-provider", compatible, compatible_digest)
        switched = discovered()["bindings"]
        assert len(switched) == 1 and switched[0]["candidate"] == compatible_digest
        assert switched[0]["consumerCandidate"] == optional_digest
        replacement = catalog("inspect-intent", org, "compatible-provider")
        assert replacement["workloads"]["api"].endswith("@" + new_image["digest"])
        revision = catalog("revoke-approval", org, compatible["id"], revision)["generation"]
        assert discovered()["bindings"] == []
        with connect(url) as db:
            db.execute("DELETE FROM registry_active WHERE organization=%s AND plugin=%s", (org,compatible["id"]))
        print("PASS compatible signed provider release changes binding only after approval and activation without rebuilding consumer")
        changed = copy.deepcopy(manifest)
        changed["version"] = "2.0.0"
        changed["capabilities"]["provided"][0]["version"] = "99.0.0"
        changed_digest = signed_candidate("different-provider", changed)
        revision, _ = prepare_optional("incompatible-provider", changed, changed_digest, revision)
        fixture_activate("incompatible-provider", changed, changed_digest)
        assert discovered()["bindings"] == []
        assert any(row["consumer"] == optional_consumer["id"] and row["capability"] == capability
                   and row["status"] == "incompatible" for row in discovered()["diagnostics"])
        with connect(url) as db:
            assert db.execute("SELECT request_id FROM registry_runtime_activation WHERE organization=%s AND plugin=%s",
                              (org,optional_consumer["id"])).fetchone() == ("consumer",)
        print("PASS live optional binding after provider activation, concurrent reads, approval withdrawal, tenant isolation and incompatible replacement")

        # PRD 0100: many providers of one interface, found only through signed, approved and serving packages.
        previous_approval = approval.read_text()
        receiver = json.loads((FIXTURES.parent / "services/interfaces.json").read_text())["interfaces"][0]
        release = receiver["versions"][0]
        contract = {"path": "/contracts/receiver.json", "digest": release["digest"]}
        assert stage((FIXTURES.parent / "services" / release["contract"]).read_bytes())["digest"] == release["digest"]

        def application(name, provided=(), consumed=(), below=False):
            package = json.loads(json.dumps(manifest).replace("org.fuzzypeanut.calendar", f"org.fuzzypeanut.{name}"))
            package["capabilities"] = {"provided": list(provided), "consumed": list(consumed)}
            root = {**package["registrations"]["routes"][0], "methods": ["GET", "POST", "PUT"]}
            package["registrations"]["routes"] = [root] + ([{**root, "id": "receiver", "prefix": root["prefix"] + "/receiver"}] if below else [])
            return package, signed_candidate(name, package)

        route = manifest["registrations"]["routes"][0]
        offer = lambda name: {"id": f"org.fuzzypeanut.{name}.receiver", "version": release["version"], "route": route["id"],
                              "interface": receiver["id"], "contract": contract}
        use = {"id": receiver["id"], "range": ">=1.0.0 <2.0.0", "contract": contract, "optional": True, "providers": "many",
               "returnRoute": route["id"]}
        tools_offer, tools_use = [], []
        if os.environ.get("FP_TEST_SERVICES") == "1":
            from service_calls import COURIER_TOOLS, TOOLS, exercise, tools_contract

            tools = {"path": "/contracts/tools.json", "digest": stage_json(tools_contract())["digest"]}
            tools_offer, tools_use = [[{"id": name, "contract": tools, **more} for name in (TOOLS, COURIER_TOOLS)] for more in (
                {"version": "1.0.0", "route": route["id"]}, {"range": ">=1.0.0 <2.0.0", "optional": True, "providers": "one"})]
        packages = {"courier": application("courier", tools_offer[1:], [use, *tools_use[:1]]),
                    "single": application("single", consumed=[dict(use, providers="one"), *tools_use[:1]]),
                    "desk": application("desk", [offer("desk"), *tools_offer[:1]], tools_use[1:]),
                    # The others offer on their own root, this one on a route below it.
                    "helpdesk": application("helpdesk", [{**offer("helpdesk"), "route": "receiver"}], below=True)}
        org, revision = "org-services", 0
        catalog("controller-key", "admit-activator", "fixture-provider", org, "fixture-key", fixture_activator)

        def services(consumer, organization="org-services", major=1):
            return catalog("service-providers", organization, f"org.fuzzypeanut.{consumer}", receiver["id"], major)

        assert services("courier") == {"consumer": {"active": False}, "providers": []}
        for name in ("courier", "single"):
            revision, plan = prepare_optional(name, *packages[name], revision)
            assert plan["bindings"] == {}
            fixture_activate(name, *packages[name])
        alone = services("courier")
        assert alone["consumer"]["active"] and alone["consumer"]["use"] == "many" and alone["providers"] == []
        assert alone["consumer"]["returnPath"].startswith("/api/v1/plugins/org.fuzzypeanut.courier")
        assert {item["kind"] for item in alone["consumer"]["returnOperations"]} == {"call", "return", "browser"}
        for name in ("desk", "helpdesk"):
            revision, _ = prepare_optional(name, *packages[name], revision)
            before = {item["pluginId"] for item in services("courier")["providers"]}
            assert packages[name][0]["id"] not in before, "a provider that does not serve yet is not listed"
            fixture_activate(name, *packages[name])
        found = services("courier")["providers"]
        assert [item["pluginId"] for item in found] == ["org.fuzzypeanut.desk", "org.fuzzypeanut.helpdesk"]
        assert [item["path"] for item in found] == ["/api/v1/plugins/org.fuzzypeanut.desk", "/api/v1/plugins/org.fuzzypeanut.helpdesk/receiver"]
        assert all(item["selected"] and item["installation"] == 1 and item["candidate"] == packages[item["pluginId"].split(".")[-1]][1]
                   and {"method": "POST", "path": "/deliveries", "kind": "call"} in item["operations"] for item in found)
        if tools_offer:
            exercise(folder, org, REGISTRY, connections["runtime"], catalog, {name: package["id"] for name, (package, _) in packages.items()},
                     lambda name: catalog("revoke-approval", org, packages[name][0]["id"], revision))
            raise SystemExit(0)
        # A use with one provider binds none of several offers until an administrator selects one.
        assert [item["selected"] for item in services("single")["providers"]] == [False, False]
        listed = discovered()
        assert listed["bindings"] == [] and {row["consumer"] for row in listed["diagnostics"]} == {"org.fuzzypeanut.single"}
        # No declaration, another major version, another organization and an unknown plugin find nothing.
        assert services("desk") == {"consumer": {"active": True, "installation": 1}, "providers": []}
        assert services("courier", major=2)["providers"] == [] and "use" not in services("courier", major=2)["consumer"]
        assert services("courier", "org-live-optional") == {"consumer": {"active": False}, "providers": []}
        catalog("service-providers", org, "org.fuzzypeanut.courier", receiver["id"], 0, error="INVALID_REQUEST")
        revision = catalog("revoke-approval", org, packages["desk"][0]["id"], revision)["generation"]
        assert [item["pluginId"] for item in services("courier")["providers"]] == ["org.fuzzypeanut.helpdesk"]
        # A replacement by an update of the platform keeps the installation. A completed uninstallation ends it.
        with connect(url) as db:
            for number, (replacing, completed, expected) in enumerate([(True, True, 1), (False, False, 1), (False, True, 2)]):
                db.execute("DELETE FROM registry_uninstall WHERE organization=%s AND completed_at IS NULL", (org,))
                db.execute("INSERT INTO registry_uninstall (organization,request_id,plugin,target,generation,completed_at,replacing) "
                           "VALUES (%s,%s,'org.fuzzypeanut.helpdesk','compose',%s,CASE WHEN %s THEN now() END,%s)",
                           (org, f"ended-{number}", revision, completed, replacing))
                assert db.execute("SELECT registry_installation(%s,'org.fuzzypeanut.helpdesk')", (org,)).fetchone()[0] == expected
            for change in ("UPDATE registry_uninstall SET replacing=true", "UPDATE registry_uninstall SET completed_at=NULL",
                           "DELETE FROM registry_uninstall"):
                try:
                    with db.transaction():
                        db.execute(change + " WHERE organization=%s AND request_id='ended-2'", (org,))
                except Exception as refused:
                    assert "completed uninstallation" in str(refused), refused
                else:
                    raise AssertionError(change)
            assert db.execute("SELECT registry_installation(%s,'org.fuzzypeanut.helpdesk')", (org,)).fetchone()[0] == 2
        approval.write_text(previous_approval)
        print("PASS several providers of one interface by signed declaration, approval and serving state, one use without a "
              "selection, organization isolation, withdrawal and installation numbers")

        catalog("inspect-intent", "org-b", request, error="OPERATION_UNKNOWN")
        entry["status"] = "revoked"
        trust_path.write_text(json.dumps({key_id: entry}))
        assert catalog("revoke-approval", "org-a", manifest["id"], 1)["generation"] == 2
        catalog("inspect-execution", "org-a", request, fence, error="EXECUTION_FENCE_INVALID")
        catalog("prepare-execution", "org-a", request, blobs, error="STALE_GENERATION")
        catalog(*check, "running", error="EXECUTION_FENCE_INVALID")
        assert catalog(*check, "quarantined")["state"] == "quarantined"
        assert catalog(*check, "cleaned")["state"] == "cleaned"
        catalog(*check, "quarantined", error="INVALID_EXECUTION_TRANSITION")
        with connect(url) as db:
            assert db.execute("SELECT count(*) FROM registry_execution_fence WHERE organization='org-a'").fetchone()[0] == 1
            assert db.execute("SELECT count(*) FROM registry_active WHERE organization='org-a'").fetchone()[0] == 0
            assert db.execute("SELECT count(*) FROM registry_journal WHERE action='observe-execution' "
                              "AND subject LIKE %s", (f"org-a/{request}/compose/%",)).fetchone() == (3,)
        print("PASS staged-byte revalidation, concurrent fence replay, cross-organization rejection and invalidation without activation")

        catalog("inspect-intent", "org-a", request, error="STALE_GENERATION")
        assert catalog("approve", "org-a", candidate, "amd64", 2, approval)["generation"] == 3
        assert catalog("trust", 1, trust_path) == {"trustGeneration": 2}
        catalog("inspect-intent", "org-a", request, error="STALE_GENERATION")
        catalog("intent", "org-a", candidate, "amd64", 3, "after-revoke", error="PUBLISHER_UNTRUSTED")
        entry["status"] = "active"
        trust_path.write_text(json.dumps({key_id: entry}))
        catalog("trust", 2, trust_path, error="INVALID_TRUST_TRANSITION")
        print("PASS TLS catalog migration, exact OCI child binding, organization isolation, grants, version reservation, repeat byte verification, concurrent admission, idempotency and authoritative revocation")

    run("verify-package", package, trust_path, blobs, "arm64", error="WORKLOAD_POLICY")
    blob = blobs / layer["digest"].split(":", 1)[1]
    blob.write_bytes(b"unexpected layer bytes")
    run("verify-package", package, trust_path, blobs, "amd64", error="ARTIFACT_MISMATCH")
    blob.write_bytes(b"fixture layer bytes")
    site = blobs / static["digest"].split(":", 1)[1]
    site.rename(folder / "outside")
    site.symlink_to(folder / "outside")
    run("verify-package", package, trust_path, blobs, "amd64", error="ARTIFACT_MISMATCH")
    site.unlink()
    (folder / "outside").rename(site)
    unsafe_config = stage_json({"os": "linux", "architecture": "amd64", "config": {"Volumes": {"/data": {}}}})
    unsafe_image = stage_json({"mediaType": oci_type, "schemaVersion": 2, "config": unsafe_config, "layers": [layer]})
    for service in manifest["services"]:
        service["image"]["digest"] = unsafe_image["digest"]
    del manifest["integrity"]["signature"]
    canonical = json.dumps(manifest, separators=(",", ":"), sort_keys=True).encode("ascii")
    manifest["integrity"]["signature"] = encoded(key.sign(canonical))
    package.write_text(json.dumps(manifest))
    run("verify-package", package, trust_path, blobs, "amd64", error="WORKLOAD_POLICY")
    print("PASS staged OCI selection, architecture denial, layer corruption, linked blob and embedded volume rejection")
print("PASS independent Ed25519 signature, SHA-256 candidate identity, mutation, revoked key and namespace binding")

timings = []
for _ in range(20):
    start = time.perf_counter()
    run("validate-local", FIXTURES / "application.json")
    timings.append((time.perf_counter() - start) * 1000)
usage = resource.getrusage(resource.RUSAGE_CHILDREN)
print(f"MEASURE 20 local validation invocations median {median(timings):.2f} ms, "
      f"maximum {max(timings):.2f} ms; maximum child RSS {usage.ru_maxrss} KiB")
