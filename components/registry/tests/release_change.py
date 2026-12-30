"""Signed candidate fixtures and transactional lifecycle checks, with synthetic runtime observation."""
from concurrent.futures import ThreadPoolExecutor
import copy
import json
import os
import time

from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from psycopg import connect


def verify_release_change(folder, template, signer, encoded, blobs, catalog, url):
    def release(version, from_range, *, database=False, object_quota=None):
        manifest = copy.deepcopy(template)
        manifest["version"] = version
        manifest["upgrade"] = {"from": from_range, "strategy": "compatible"}
        for service in manifest["services"]:
            service["storage"] = {"database": database}
            if object_quota is not None:
                service["storage"]["objectQuotaBytes"] = object_quota
            service.pop("migration", None)
        del manifest["integrity"]["signature"]
        canonical = json.dumps(manifest, separators=(",", ":"), sort_keys=True).encode("ascii")
        manifest["integrity"]["signature"] = encoded(signer.sign(canonical))
        description = folder / f"release-{version}.json"
        description.write_text(json.dumps(manifest))
        return catalog("stage", description, blobs, "amd64")["candidate"]

    installed = release("9.0.0", ">=8.0.0 <9.0.0")
    upgraded = release("9.1.0", ">=9.0.0 <9.1.0")
    incompatible = release("9.2.0", ">=8.0.0 <9.0.0")
    database = release("9.3.0", ">=9.0.0 <9.3.0", database=True)
    object_storage = release("9.4.0", ">=9.0.0 <9.4.0", object_quota=1024)
    org = "org-release"
    plugin = template["id"]
    target = "compose"
    approval = folder / "release-approval.json"
    approval.write_text(json.dumps({"grants":[template["permissions"]["requests"][0]["id"]], "frontend":True}))
    public = folder / "release-activator.pem"
    public.write_bytes(signer.public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo))
    catalog("approve", org, installed, "amd64", 0, approval)
    catalog("controller-key", "admit-activator", "release-fixture", org, "fixture", public)

    def prepare(candidate, revision, request):
        catalog("intent", org, candidate, "amd64", revision, request)
        fence = catalog("prepare-execution", org, request, blobs)["fence"]
        with connect(url) as db:
            db.execute("INSERT INTO registry_execution_observation (organization,request_id,target,state) "
                       "VALUES (%s,%s,%s,'running')", (org, request, target))
        return fence

    def activate(request, fence):
        with connect(url) as db:
            verified_key = db.execute("SELECT public_key FROM registry_controller_key "
                                      "WHERE issuer='release-fixture' AND organization=%s", (org,)).fetchone()[0]
            return db.execute("SELECT registry_activate_runtime(%s,%s,%s,%s,%s,%s,%s,%s)",
                              (org,request,fence,target,"release-fixture","fixture",verified_key,
                               int(time.time())+5)).fetchone()[0]

    def confirm_cleanup(request):
        with connect(url) as db:
            db.execute("UPDATE registry_execution_observation SET state='cleaned' "
                       "WHERE organization=%s AND request_id=%s", (org, request))

    first_fence = prepare(installed, 1, "initial")
    assert activate("initial", first_fence)
    catalog("approve", org, upgraded, "amd64", 1, approval, error="EXPLICIT_RELEASE_CHANGE_REQUIRED")
    catalog("approve-upgrade", org, incompatible, "amd64", 1, approval, error="INCOMPATIBLE_UPGRADE")
    catalog("approve-rollback", org, upgraded, "amd64", 1, approval, error="UNKNOWN_ROLLBACK_RELEASE")
    for stateful in (database, object_storage):
        catalog("approve-upgrade", org, stateful, "amd64", 1, approval, error="STATEFUL_RELEASE_CHANGE_REQUIRES_RECOVERY")
    assert catalog("approve-upgrade", org, upgraded, "amd64", 1, approval)["generation"] == 2
    with connect(url) as db:
        assert db.execute("SELECT count(*) FROM registry_eligible_activation WHERE organization=%s",
                          (org,)).fetchone() == (0,)
    second_fence = prepare(upgraded, 2, "upgrade")
    assert not activate("upgrade", second_fence)
    assert not activate("initial", first_fence)
    if os.environ.get("FP_TEST_RELEASE_TRANSITION") == "1":
        assert catalog("approve-rollback", org, installed, "amd64", 2, approval)["generation"] == 3
        with connect(url) as db:
            assert db.execute("SELECT count(*) FROM registry_eligible_activation WHERE organization=%s",
                              (org,)).fetchone() == (0,)
        assert not activate("upgrade", second_fence)
        confirm_cleanup("upgrade")
        assert catalog("approve-upgrade", org, upgraded, "amd64", 3, approval)["generation"] == 4
        second_fence = prepare(upgraded, 4, "retry-upgrade")
        upgrade = "retry-upgrade"
        revision = 4
    else:
        upgrade = "upgrade"
        revision = 2
    confirm_cleanup("initial")
    assert activate(upgrade, second_fence)
    assert activate(upgrade, second_fence)
    assert catalog("approve-rollback", org, installed, "amd64", revision, approval)["generation"] == revision + 1
    third_fence = prepare(installed, revision + 1, "rollback")
    assert not activate("rollback", third_fence)
    confirm_cleanup(upgrade)
    assert activate("rollback", third_fence)
    with connect(url) as db:
        assert db.execute("SELECT candidate FROM registry_eligible_activation WHERE organization=%s",
                          (org,)).fetchone() == (installed,)
        assert db.execute("SELECT count(*) FROM registry_activation_history WHERE organization=%s AND plugin=%s",
                          (org, plugin)).fetchone() == (3,)
    print("PASS signed stateless release upgrade and history-bound rollback require fresh approval and predecessor cleanup")
    if os.environ.get("FP_TEST_UNINSTALL") == "1":
        revision += 1
        catalog("uninstall-retain", org, plugin, "uninstall", target, revision, error="DISABLE_REQUIRED")
        revision = catalog("revoke-approval", org, plugin, revision)["generation"]
        with ThreadPoolExecutor(max_workers=2) as operators:
            outcomes = list(operators.map(lambda _: catalog(
                "uninstall-retain", org, plugin, "uninstall", target, revision), range(2)))
        assert outcomes == [{"state":"cleanupPending","data":"retained"}] * 2
        catalog("approve", org, installed, "amd64", revision, approval, error="UNINSTALL_PENDING")
        catalog("uninstall-retain", org, plugin, "uninstall", "kubernetes", revision, error="IDEMPOTENCY_CONFLICT")
        confirm_cleanup("rollback")
        for _ in range(2):
            assert catalog("uninstall-retain", org, plugin, "uninstall", target, revision) == {
                "state":"uninstalled", "data":"retained"}
        catalog("approve", org, installed, "amd64", revision, approval, error="PERMISSIONS_PENDING")
        with connect(url) as db:
            # TEST ADAPTER: this fixture has no Authorization that confirms the end of the access (PRD 0102).
            db.execute("UPDATE registry_permission_event SET delivered_at=clock_timestamp() WHERE organization=%s", (org,))
        assert catalog("approve", org, installed, "amd64", revision, approval)["generation"] == revision+1
        with connect(url) as db:
            assert db.execute("SELECT count(*) FROM registry_journal WHERE action='uninstall-requested' "
                              "AND subject=%s", (f"{org}/{plugin}/uninstall",)).fetchone() == (1,)
        print("PASS concurrent retained uninstall waits for cleanup, rejects conflicting replay and permits fresh reinstallation")
