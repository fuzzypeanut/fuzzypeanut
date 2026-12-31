"""Operator-only live fixture. Supply a disposable registry database and staged OCI blobs."""
import base64
from hashlib import sha256
from http.client import HTTPSConnection
import json
import os
from pathlib import Path
import subprocess
import ssl
import sys
import time
import tempfile

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, NoEncryption, PrivateFormat, PublicFormat
from psycopg import connect


def encoded(value):
    return base64.urlsafe_b64encode(value).rstrip(b"=").decode("ascii")


with tempfile.TemporaryDirectory() as work:
    root = Path(work)
    state = Path("/live/state")
    credential = Path("/fixture/first-migration").read_text().strip()
    url = f"postgresql://fp_registry_migration:{credential}@postgres/fp_registry?sslrootcert=/fixture/ca.crt"
    connection = root / "database-url"
    connection.write_text(url)
    env = dict(os.environ, FP_DATABASE_URL_FILE=str(connection))

    def catalog(*arguments, error=None, role="migration"):
        process_env = env
        if role == "runtime":
            runtime = root / "runtime-url"
            password = Path("/fixture/first-runtime").read_text().strip()
            runtime.write_text(f"postgresql://fp_registry_runtime:{password}@postgres/fp_registry?sslrootcert=/fixture/ca.crt")
            process_env = dict(env, FP_DATABASE_URL_FILE=str(runtime))
        result = subprocess.run(["/live/bin/fp-registry", "catalog", *map(str, arguments)],
                                env=process_env, capture_output=True, text=True)
        assert result.returncode == int(error is not None), result.stderr
        assert result.stderr.strip() == (error or ""), result.stderr
        return json.loads(result.stdout) if result.stdout else None

    org, request = "org-live3", os.environ.get("FP_FIXTURE_OPERATION", "live-operation")
    def route_lookup():
        path = "/api/v1/plugins/org.fuzzypeanut.calendar"
        now = int(time.time())
        fields = {"iss":"gateway","sub":"gateway","aud":"fp.registry","scope":"registry:resolve-route",
                  "org":org,"request":"GET","fence":sha256(path.encode()).hexdigest(),"iat":now,"exp":now+4}
        header = {"alg":"EdDSA","typ":"JWT","kid":"key-1"}
        message = ".".join(encoded(json.dumps(value).encode()) for value in (header, fields))
        key = Ed25519PrivateKey.from_private_bytes((state / "gateway.key").read_bytes())
        proof = message+"."+encoded(key.sign(message.encode()))
        ctx = ssl.create_default_context(cafile="/fixture/ca.crt")
        peer = HTTPSConnection("client", 8443, context=ctx, timeout=4)
        try:
            peer.request("POST", "/internal/v1/registry/routes/resolve",
                         json.dumps({"organization":org,"method":"GET","path":path}),
                         headers={"Authorization":"Bearer "+proof,"Content-Type":"application/json"})
            response = peer.getresponse()
            return response.status, json.loads(response.read())
        finally:
            peer.close()
    step = sys.argv[1]
    native_install = os.environ.get("FP_TEST_LIVE_NATIVE_INSTALL") == "1"
    native_releases = os.environ.get("FP_TEST_LIVE_NATIVE_RELEASES") == "1"
    browser = os.environ.get("FP_TEST_LIVE_BROWSER") == "1" or native_install
    if step == "prepare":
        catalog("migrate")
        workload = Path("/live/image").read_text().strip()
        repo, digest = workload.split("@")
        manifest = json.loads(Path("/contracts/fixtures/connector.json").read_text())
        manifest["services"] = [manifest["services"][0]]
        manifest["services"][0]["image"] = {"repository": repo, "digest": digest}
        used = manifest["capabilities"]["consumed"]
        # With this use the workload takes part in calls between applications (PRD 0100), although nothing offers it.
        manifest["capabilities"]["consumed"] = ([dict(used[0], providers="one")]
                                                if os.environ.get("FP_TEST_LIVE_SERVICES") == "1" else [])
        manifest["registrations"]["contributions"] = []
        manifest["services"][0].pop("migration", None)
        manifest["services"][0]["storage"] = {"database": False}
        blobs = Path("/live/blobs")
        contract = b'{"fixture":"synthetic runtime contract test data"}'
        content = sha256(contract).hexdigest()
        fixture_blob = blobs / content
        if fixture_blob.exists():
            assert fixture_blob.read_bytes() == contract
        else:
            fixture_blob.write_bytes(contract)

        def bind(value):
            if isinstance(value, dict):
                if "path" in value and "digest" in value:
                    value["digest"] = "sha256:" + content
                for nested in value.values():
                    bind(nested)
            if isinstance(value, list):
                for nested in value:
                    bind(nested)

        bind(manifest)
        if browser:
            js = Path("/tests/browser-module.mjs").read_bytes()
            digest = sha256(js).hexdigest()
            (blobs / digest).write_bytes(js)
            (state / "frontend-blob").write_text(digest)
            manifest["category"] = "application"
            manifest["sdks"]["typescript"] = ">=0.1.0 <0.2.0"
            manifest["frontend"] = {"entrypoint":"/main.js", "mountApi":">=1.0.0 <2.0.0",
                                    "assets":[{"path":"/main.js","digest":"sha256:" + digest}]}
        key = Ed25519PrivateKey.generate()
        del manifest["integrity"]["signature"]
        canonical = json.dumps(manifest, separators=(",", ":"), sort_keys=True).encode("ascii")
        manifest["integrity"]["signature"] = encoded(key.sign(canonical))
        signed, trust, approval = (root / name for name in ("manifest", "trust", "approval"))
        signed.write_text(json.dumps(manifest))
        if os.environ.get("FP_TEST_LIVE_RELEASE_CHANGE") == "1":
            (state / "initial-manifest.json").write_text(json.dumps(manifest))
            key_file = state / "publisher.key"
            key_file.touch(mode=0o600)
            key_file.write_bytes(key.private_bytes(Encoding.Raw, PrivateFormat.Raw, NoEncryption()))
        trust.write_text(json.dumps({manifest["integrity"]["keyId"]: {
            "publisher": manifest["publisher"], "namespace": manifest["publisher"], "status": "active",
            "public_key": encoded(key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)),
        }}))
        approval.write_text(json.dumps({"grants": [row["id"] for row in manifest["permissions"]["requests"]],
                                        "frontend": browser}))
        catalog("trust", 0, trust)
        if native_install:
            (Path("/live/browser")/"manifest.json").write_text(json.dumps(manifest))
            if native_releases:
                previous = manifest["version"]
                manifest["upgrade"]["from"] = "=" + previous
                manifest["upgrade"]["strategy"] = "compatible"
                manifest["version"] = "1.3.0"
                repository, digest = Path("/live/upgrade-image").read_text().strip().split("@")
                manifest["services"][0]["image"] = {"repository":repository,"digest":digest}
                del manifest["integrity"]["signature"]
                canonical = json.dumps(manifest,separators=(",",":"),sort_keys=True).encode("ascii")
                manifest["integrity"]["signature"] = encoded(key.sign(canonical))
                (Path("/live/browser")/"upgrade.json").write_text(json.dumps(manifest))
            sys.exit(0)
        candidate = catalog("stage", signed, blobs, "amd64")["candidate"]
        gen = catalog("approve", org, candidate, "amd64", 0, approval)["generation"]
        expected = catalog("intent", org, candidate, "amd64", gen, request)
        fence = catalog("prepare-execution", org, request, blobs)
        assert fence["intent"] == expected and expected["workloads"]["api"] == workload
        (state / "fence.json").write_text(json.dumps(fence))
        print("PASS real OCI bytes and signed fixture bound to a durable execution fence")
    elif step == "controller":
        key = Ed25519PrivateKey.generate()
        private = state / "controller.key"
        os.umask(0o077)
        with private.open("xb") as output:
            output.write(key.private_bytes(Encoding.DER, PrivateFormat.PKCS8, NoEncryption()))
        public = root / "controller.pem"
        public.write_bytes(key.public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo))
        catalog("controller-key", "admit", "controller", org, "key-1", public)
        runtime = Path("/fixture/first-runtime").read_text().strip()
        (state / "registry-url").write_text(
            f"postgresql://fp_registry_runtime:{runtime}@postgres/fp_registry?sslrootcert=/run/fp/ca.crt")
    elif step == "identity":
        identity = "/live/bin/fp-identity"
        role = Path("/fixture/third-migration").read_text().strip()
        migration = state / "identity-migration-url"
        migration.write_text(f"postgresql://fp_identity_migration:{role}@postgres/fp_identity?sslrootcert=/fixture/ca.crt")
        identity_env = dict(os.environ, FP_DATABASE_URL_FILE=str(migration))
        subprocess.run([identity, "migrate"], env=identity_env, check=True)
        trust = {}
        for public in state.glob("fp.workload.*.pub"):
            principal = public.name.removesuffix(".pub")
            subprocess.run([identity, "workload-key", "admit", "fixture", principal, str(public)],
                           env=identity_env, check=True)
            trust[principal] = {"public_key_file":f"/state/{public.name}", "scopes":["identity:workload-readiness"]}
        (state / "identity-trust.json").write_text(json.dumps(trust))
        role = Path("/fixture/third-runtime").read_text().strip()
        (state / "identity-url").write_text(
            f"postgresql://fp_identity_runtime:{role}@postgres/fp_identity?sslrootcert=/run/fp/ca.crt")
        key = Ed25519PrivateKey.generate()
        (state / "activator.key").write_bytes(key.private_bytes(Encoding.DER, PrivateFormat.PKCS8, NoEncryption()))
        (state / "activator.pem").write_bytes(key.public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo))
        catalog("controller-key", "admit-activator", "activator", org, "key-1", state / "activator.pem")
        key = Ed25519PrivateKey.generate()
        (state / "gateway.key").write_bytes(key.private_bytes(Encoding.Raw, PrivateFormat.Raw, NoEncryption()))
        (state / "gateway.pem").write_bytes(key.public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo))
        catalog("controller-key", "admit-gateway", "gateway", org, "key-1", state / "gateway.pem")
        assert route_lookup()[0] == 404
        print("PASS running workload did not publish a route without activation")
    elif step in {"upgrade", "rollback"}:
        previous = json.loads((state / "fence.json").read_text())["intent"]
        manifest = json.loads((state / "initial-manifest.json").read_text())
        if step == "upgrade":
            repository, digest = Path("/live/upgrade-image").read_text().strip().split("@")
            manifest["upgrade"]["from"] = "=" + manifest["version"]
            manifest["version"] = "1.3.0"
            manifest["services"][0]["image"] = {"repository":repository,"digest":digest}
            del manifest["integrity"]["signature"]
            key = Ed25519PrivateKey.from_private_bytes((state / "publisher.key").read_bytes())
            canonical = json.dumps(manifest, separators=(",", ":"), sort_keys=True).encode("ascii")
            manifest["integrity"]["signature"] = encoded(key.sign(canonical))
        description = root / "candidate.json"
        description.write_text(json.dumps(manifest))
        candidate = catalog("stage", description, "/live/blobs", "amd64")["candidate"]
        approval = root / "release-approval.json"
        approval.write_text(json.dumps({"grants":previous["grants"],"frontend":browser}))
        revision = catalog("approve-"+step, org, candidate, "amd64", previous["generation"], approval)["generation"]
        assert route_lookup()[0] == 404
        next_request = "live-"+step
        catalog("intent", org, candidate, "amd64", revision, next_request)
        execution = catalog("prepare-execution", org, next_request, "/live/blobs")
        (state / f"{step}.json").write_text(json.dumps(execution))
        print(f"PASS signed {step} approval withdrew old route and fenced the exact replacement")
    elif step == "admit-next-readiness":
        identity_url = str(state / "identity-migration-url")
        principal = sys.argv[2]
        public = state / f"{principal}.pub"
        subprocess.run(["/live/bin/fp-identity", "workload-key", "admit", "fixture", principal, str(public)],
                       env=dict(os.environ, FP_DATABASE_URL_FILE=identity_url), check=True)
        path = state / "identity-trust.json"
        trust = json.loads(path.read_text())
        trust[principal] = {"public_key_file":f"/state/{public.name}", "scopes":["identity:workload-readiness"]}
        replacement = path.with_suffix(".next")
        replacement.write_text(json.dumps(trust))
        replacement.replace(path)
    elif step.startswith("purge-"):
        from live_purge import run
        run(step, catalog, state)
    elif step in {"uninstall-pending", "uninstall-complete"}:
        target = sys.argv[2]
        expected = json.loads((state / "fence.json").read_text())["intent"]
        action = ("uninstall-retain", org, expected["plugin"], "fixture-uninstall", target,
                  expected["generation"] + 1)
        outcome = "cleanupPending" if step.endswith("pending") else "uninstalled"
        for _ in range(2):
            assert catalog(*action) == {"state":outcome,"data":"retained"}
        print(f"PASS live uninstall recorded {outcome} and retained data on replay")
    elif step == "reapprove-after-uninstall":
        intent = json.loads((state / "fence.json").read_text())["intent"]
        revision = intent["generation"] + 1
        approval = root / "retained-approval.json"
        approval.write_text(json.dumps({"grants":intent["grants"],"frontend":browser}))
        with connect(url) as db:
            # TEST ADAPTER: this fixture has no Authorization that confirms the end of the access (PRD 0102).
            assert db.execute("UPDATE registry_permission_event SET delivered_at=clock_timestamp() WHERE organization=%s "
                              "AND delivered_at IS NULL", (org,)).rowcount >= 1
        assert catalog("approve", org, intent["candidate"], intent["architecture"], revision,
                       approval)["generation"] == revision + 1
        catalog("intent", org, intent["candidate"], intent["architecture"], revision + 1, "live-reinstall")
        fence = catalog("prepare-execution", org, "live-reinstall", "/live/blobs")
        (state / "reinstall.json").write_text(json.dumps(fence))
        print("PASS independent fresh approval and execution fence after live uninstall")
    elif step == "native-install-fence":
        receipt = json.loads(Path("/live/browser/install.json").read_text())
        catalog("pending-native-installs",org,error="CATALOG_UNAVAILABLE",role="runtime")
        installations = catalog("pending-native-installs",org)["installations"]
        target = sys.argv[2]
        enrolling = os.environ.get("FP_TEST_LIVE_ENROLLMENT") == "1"

        def activated_installation():
            # Match the queue's exclusion of eligible activations. A fence alone
            # does not prove this installation is running on the expected target.
            with connect(url) as db:
                rows = db.execute("""SELECT f.nonce::text FROM registry_runtime_activation a
                    JOIN registry_eligible_activation e USING (organization,plugin)
                    JOIN registry_execution_fence f USING (organization,request_id)
                    WHERE a.organization=%s AND a.request_id=%s AND a.target=%s""",
                    (org,receipt["requestId"],target)).fetchall()
            assert len(rows) == 1, "installation missing without an eligible activation on the assigned target"
            return {"requestId":receipt["requestId"],"fence":rows[0][0]}

        if installations:
            pending, = installations
        else:
            assert enrolling
            pending = activated_installation()
        assert pending["requestId"] == receipt["requestId"]
        if os.environ.get("FP_TEST_LIVE_NATIVE_WATCH") == "1":
            from cryptography.hazmat.primitives.serialization import load_der_private_key
            other_target = "compose" if target == "kubernetes" else "kubernetes"
            def queue(selected,issuer,key,key_id="key-1"):
                now = int(time.time())
                fields = {"iss":issuer,"sub":issuer,"aud":"fp.registry","scope":f"registry:list-native-installs:{selected}",
                    "org":org,"request":"native-install","fence":"queue","iat":now,"exp":now+4}
                header = {"alg":"EdDSA","typ":"JWT","kid":key_id}
                signed = ".".join(encoded(json.dumps(value).encode()) for value in (header,fields))
                proof = signed+"."+encoded(key.sign(signed.encode()))
                peer = HTTPSConnection("client",8443,context=ssl.create_default_context(cafile="/fixture/ca.crt"),timeout=4)
                try:
                    peer.request("POST",f"/internal/v1/registry/execution/native-queue/{selected}/reconcile",
                        json.dumps({"organization":org,"request":"native-install","fence":"queue"}),
                        headers={"Authorization":"Bearer "+proof,"Content-Type":"application/json"})
                    result = peer.getresponse()
                    return result.status,json.loads(result.read())
                finally:
                    peer.close()
            controller_key = load_der_private_key((state/"controller.key").read_bytes(),None)
            status, current_queue = queue(target,"controller",controller_key)
            assert status == 200 and current_queue["organization"] == org and current_queue["target"] == target
            # The unattended controller can activate between the catalog and HTTPS reads.
            if enrolling and not current_queue["installations"]:
                assert activated_installation() == pending, "the activated fence changed"
            else:
                assert installations and pending in current_queue["installations"]
            assert queue(other_target,"controller",controller_key) == (200,
                {"organization":org,"target":other_target,"installations":[]})
            route_key = Ed25519PrivateKey.from_private_bytes((state/"gateway.key").read_bytes())
            assert queue(target,"gateway",route_key)[0] == 403
            snapshot = catalog("inspect-execution",org,pending["requestId"],pending["fence"])
            fence = {"fence":pending["fence"],"intent":snapshot}
            print("PASS controller queue denied the route key and isolated the install to the assigned runtime")
        else:
            fence = catalog("prepare-execution",org,pending["requestId"],"/live/blobs")
        assert fence["intent"]["requestId"] == pending["requestId"] and fence["fence"] == pending["fence"]
        with connect(url) as db:
            journal = db.execute("""SELECT j.action,j.operator=r.actor::text
                FROM registry_install_receipt r JOIN registry_journal j ON j.subject=r.request_id::text
                WHERE r.organization=%s AND r.request_id::text=%s ORDER BY j.id""",
                (org,pending["requestId"])).fetchall()
        assert journal == [("intent",True),("prepare-execution",True)], journal
        (state/"fence.json").write_text(json.dumps(fence))
        print("PASS the Shell-created intent and fence matched the protected controller input")
    elif step == "native-install-workspace":
        from live_ingress import workspace
        status, route = route_lookup()
        assert status == 200, (status,route)
        assert catalog("pending-native-installs",org)["installations"] == []
        workspace(route,sys.argv[2])
    elif step == "enrollment-trust":
        from live_ingress import enrollment_trust
        enrollment_trust()
    elif step == "dynamic-workspace":
        from live_ingress import dynamic_workspace
        assert route_lookup()[0] == 404
        dynamic_workspace()
    elif step == "dynamic-route":
        status, route = route_lookup()
        assert status == 200, (status, route)
        destination = route["destination"]
        assert destination["host"] == "fp-" + sys.argv[2] and destination["port"] == 8080, destination
        print("PASS Registry resolved the workload host and port from the shared workload name")
    elif step == "seed-ingress":
        from live_ingress import seed
        status, route = route_lookup()
        assert status == (404 if native_install else 200), (status, route)
        seed(None if native_install else route, sys.argv[2])
    elif step == "browser-session":
        from live_ingress import issue_session
        target = Path("/live/browser/session.json")
        target.touch(mode=0o600)
        target.write_text(json.dumps({"handle":issue_session()}))
    elif step == "verify-ingress":
        from live_ingress import verify
        verify()
    elif step == "activated":
        expected = json.loads((state/"fence.json").read_text())["intent"]
        with connect(url) as db:
            assert db.execute("SELECT target,request_id FROM registry_runtime_activation WHERE organization=%s",
                              (org,)).fetchone() == (sys.argv[2],request)
            assert db.execute("SELECT count(*) FROM registry_eligible_activation WHERE organization=%s",
                              (org,)).fetchone() == (1,)
            if native_releases:
                previous_live = db.execute("""SELECT e.request_id FROM registry_execution_observation e
                    JOIN registry_intent i USING (organization,request_id)
                    WHERE i.organization=%s AND i.plugin=%s AND e.request_id<>%s AND e.state<>'cleaned'""",
                    (org,expected["plugin"],expected["requestId"])).fetchall()
                assert previous_live == []
        print("PASS fresh mTLS challenge verified deployed application identity before registry activation")
        status, route = route_lookup()
        assert status == 200, (status, route)
        expected_image = expected["workloads"]["api"] if native_install else Path("/live/image").read_text().strip()
        assert route["destination"]["image"] == expected_image
        assert route["destination"]["workloadIdentity"].startswith("fp.workload.")
        print("PASS authenticated route lookup bound the activated application to the deployed image and workload identity")
    elif step == "submitted":
        targets = ("compose", "kubernetes") if sys.argv[2] == "1" else ("compose",)
        with connect(url) as db:
            observations = db.execute(
                "SELECT target,state FROM registry_execution_observation "
                "WHERE organization=%s AND request_id=%s ORDER BY target", (org, request)
            ).fetchall()
            assert observations == [(target, "running") for target in targets], observations
            for action in ("submit-execution", "observe-runtime-running"):
                assert db.execute("SELECT count(*) FROM registry_journal WHERE action=%s "
                                  "AND operator='controller'", (action,)).fetchone() == (len(targets),)
            assert db.execute("SELECT count(*) FROM registry_active WHERE organization=%s",
                              (org,)).fetchone() == (0,)
        if native_install:
            assert route_lookup()[0] == 404
        print("PASS authenticated submissions and running observations survived controller restart without duplicate journal or activation")
    elif step == "cleaned":
        if os.environ.get("FP_TEST_LIVE_NATIVE_WATCH") == "1":
            targets = (sys.argv[2],)
        else:
            targets = ("compose", "kubernetes") if sys.argv[2] == "1" else ("compose",)
        with connect(url) as db:
            rows = db.execute("SELECT target,state FROM registry_execution_observation "
                              "WHERE organization=%s AND request_id=%s ORDER BY target", (org, request)).fetchall()
            assert rows == [(target, "cleaned") for target in targets], rows
            assert db.execute("SELECT count(*) FROM registry_journal WHERE action='observe-runtime-cleaned' "
                              "AND operator='controller' AND subject LIKE %s",
                              (f"{org}/{request}/%",)).fetchone() == (len(targets),)
        print("PASS exact durable cleanup recorded once per target after workload exit")
    elif step == "quarantine-compose":
        prepared = json.loads((state / "fence.json").read_text())
        fence = prepared["fence"]
        assert catalog("observe-execution", org, request, fence, "compose", "quarantined")["state"] == "quarantined"
        assert catalog("inspect-execution", org, request, fence) == prepared["intent"]
    elif step in {"resume", "withdraw", "observe", "clean"}:
        prepared = json.loads((state / "fence.json").read_text())
        fence, expected = prepared["fence"], prepared["intent"]
        if step == "resume":
            assert catalog("inspect-execution", org, request, fence) == expected
            assert catalog("prepare-execution", org, request, "/live/blobs") == prepared
            print("PASS new registry process verified the same approved image and durable fence")
        elif step in {"observe", "clean"}:
            state_name = "running" if step == "observe" else "cleaned"
            for target in ("compose", "kubernetes"):
                assert catalog("observe-execution", org, request, fence, target, state_name)["state"] == state_name
            print(f"PASS durable per-target {state_name} observations")
        else:
            started = time.monotonic()
            catalog("revoke-approval", org, expected["plugin"], expected["generation"])
            acknowledged = time.monotonic()
            catalog("inspect-execution", org, request, fence, error="EXECUTION_FENCE_INVALID")
            denied = time.monotonic()
            assert denied-started < 5
            print(f"MEASURE pending fence denied in {(denied-started)*1000:.2f} ms from operator invocation "
                  f"and {(denied-acknowledged)*1000:.2f} ms after acknowledgement")
            catalog("prepare-execution", org, request, "/live/blobs", error="STALE_GENERATION")
            targets = ("compose",) if sys.argv[2:] == ["0"] else ("compose", "kubernetes")
            for target in targets:
                catalog("observe-execution", org, request, fence, target, "running", error="EXECUTION_FENCE_INVALID")
                with connect(url) as db:
                    row = db.execute("SELECT state FROM registry_execution_observation "
                                     "WHERE organization=%s AND request_id=%s AND target=%s",
                                     (org, request, target)).fetchone()
                if row != ("cleaned",):
                    assert catalog("observe-execution", org, request, fence, target, "quarantined")["state"] == "quarantined"
            with connect(url) as db:
                assert db.execute("SELECT count(*) FROM registry_active WHERE organization=%s",
                                  (org,)).fetchone()[0] == 0
            if (state / "gateway.key").is_file():
                assert route_lookup()[0] == 404
                print("PASS approval withdrawal removed the published route for the deployed application")
            print("PASS revoked while workloads were running; stale execution denied and no active entry")
    else:
        raise SystemExit("unknown fixture stage")
