"""Disposable lifecycle fixture for the independent PostgreSQL data owner."""
import base64
from hashlib import sha256
import os
import json
from pathlib import Path

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, NoEncryption, PrivateFormat, PublicFormat
from psycopg import connect


def run(step, catalog, state):
    org = "org-live3"
    plugin = "org.fuzzypeanut.calendar"
    scope = "initial-install"
    purge = "fixture-purge"
    uninstall = "fixture-uninstall"
    password = Path("/fixture/second-migration").read_text().strip()
    url = f"postgresql://fp_lifecycle_app_migration:{password}@postgres/fp_lifecycle_app?sslrootcert=/fixture/ca.crt"

    def save(name, value):
        path = state / name
        path.write_text(json.dumps(value))
        return path

    if step in ("purge-grant-browser", "purge-verified") and os.environ.get("FP_TEST_LIVE_NATIVE_UNINSTALL") == "1":
        registry_password = Path("/fixture/first-migration").read_text().strip()
        with connect(f"postgresql://fp_registry_migration:{registry_password}@postgres/fp_registry?sslrootcert=/fixture/ca.crt") as db:
            (purge,) = db.execute("SELECT request_id FROM registry_purge WHERE organization=%s AND plugin=%s "
                                  "AND browser_actor IS NOT NULL AND confirmed_at IS NOT NULL", (org,plugin)).fetchone()

    if step in ("purge-deny-browser", "purge-allow-browser"):
        from live_ingress import cli, database
        policy = json.loads((state / "ingress-policy.json").read_text())
        if step == "purge-deny-browser":
            policy["entitlements"] = [rule for rule in policy["entitlements"] if rule["action"] != "platform.plugins.purge"]
        cli("authorization",database("authorization","migration","second"),"install-policy","fixture",org,
            "1" if step=="purge-deny-browser" else "2",str(save("purge-policy.json",policy)))
    elif step == "purge-grant-browser":
        status = catalog("purge", "status", org, purge)
        assert status["state"] == "confirmed"
        assert (status["plan"]["organization"],status["plan"]["plugin"],status["plan"]["scope"]) == (org,plugin,scope)
        plan_hash = status["planHash"]
        save("purge-plan-hash.json",plan_hash)
        with connect(url) as db:
            db.execute("INSERT INTO fp_retained.purge_grant (plan_hash,organization,plugin,scope_id) VALUES (%s,%s,%s,%s)",
                       (plan_hash, org, plugin, scope))
    elif step in ("purge-prepare", "purge-bind-browser"):
        key = Ed25519PrivateKey.generate()
        secret = Path("/live/owner/key")
        secret.touch(mode=0o600)
        secret.write_bytes(key.private_bytes(Encoding.PEM, PrivateFormat.PKCS8, NoEncryption()))
        public = base64.urlsafe_b64encode(key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)).decode().rstrip("=")
        if step == "purge-bind-browser":
            assert catalog("purge", "bind-owner", org, "registration", plugin, scope, public)["state"] == "bound"
            return
        command = ("purge", "prepare", org, purge, plugin, uninstall, scope)
        catalog(*command, role="runtime", error="CATALOG_UNAVAILABLE")
        catalog(*command, error="PURGE_OWNER_UNKNOWN")
        assert catalog("purge", "bind-owner", org, "registration", plugin, scope, public)["state"] == "bound"
        catalog("purge", "bind-owner", org, "registration", plugin, scope, public, error="PURGE_OWNER_ALREADY_BOUND")
        stale = catalog("purge", "prepare", org, "expired-purge", plugin, uninstall, scope)
        stale["plan"]["confirmationExpires"] = 0
        canonical = json.dumps(stale["plan"], sort_keys=True, separators=(",", ":")).encode()
        stale["planHash"] = base64.urlsafe_b64encode(sha256(canonical).digest()).decode().rstrip("=")
        registry_password = Path("/fixture/first-migration").read_text().strip()
        registry_url = (f"postgresql://fp_registry_migration:{registry_password}"
                        "@postgres/fp_registry?sslrootcert=/fixture/ca.crt")
        with connect(registry_url) as fixture_db:
            fixture_db.execute("UPDATE registry_purge SET plan=%s::jsonb WHERE request_id='expired-purge'",
                               (json.dumps(stale["plan"]),))
        catalog("purge", "confirm", org, "expired-purge", save("purge-stale.json", stale),
                error="PURGE_CONFIRMATION_DENIED")
        prepared = catalog(*command)
        original = save("purge-confirmation.json", prepared)
        for field, altered in (("organization", "other"), ("plugin", "org.example.other"), ("scope", "other")):
            invalid = {**prepared, "plan": {**prepared["plan"], field: altered}}
            catalog("purge", "confirm", org, purge, save("purge-altered.json", invalid),
                    error="PURGE_CONFIRMATION_DENIED")
        assert catalog("purge", "confirm", org, purge, original)["state"] == "confirmed"
        catalog("purge", "confirm", org, purge, original, error="PURGE_CONFIRMATION_DENIED")
        plan_hash = prepared["planHash"]
        save("purge-plan-hash.json", plan_hash)
        with connect(url) as db:
            db.execute("INSERT INTO fp_retained.purge_grant (plan_hash,organization,plugin,scope_id) VALUES (%s,%s,%s,%s)",
                       (plan_hash, org, plugin, scope))
        print("PASS purge used separate authorization and rejected stale, altered and replayed confirmation")
    elif step == "purge-release-hold":
        with connect(url) as db:
            row = db.execute("SELECT count(*) FROM fp_retained.record WHERE organization=%s AND plugin=%s AND scope_id='initial-install'",
                             (org, plugin)).fetchone()
            assert row == (1,)
            db.execute("UPDATE fp_retained.scope SET held=false WHERE organization=%s AND plugin=%s AND scope_id=%s",
                       (org, plugin, scope))
        print("PASS hold, unauthorized and out-of-scope attempts preserved data")
    elif step == "purge-verified":
        plan_hash = json.loads((state / "purge-plan-hash.json").read_text())
        forged = save("purge-forged.json", {"planHash":plan_hash,"signature":"invalid"})
        catalog("purge", "complete", org, purge, forged, error="PURGE_RECEIPT_DENIED")
        approve = json.loads((state / "fence.json").read_text())["intent"]
        approval = save("purge-blocked-approval.json", {"grants":approve["grants"],"frontend":False})
        catalog("approve", org, approve["candidate"], approve["architecture"], approve["generation"]+1, approval,
                error="PURGE_PENDING")
        receipt = state / "purge-receipt.json"
        for _ in range(2):
            assert catalog("purge", "complete", org, purge, receipt) == {"state":"purged","planHash":plan_hash}
        with connect(url) as db:
            assert db.execute("SELECT organization,plugin FROM fp_retained.record ORDER BY organization,plugin").fetchall() == [
                (org, plugin), (org, "other.plugin"), ("other-org", plugin)]
            assert db.execute("SELECT removed FROM fp_retained.purge_grant WHERE plan_hash=%s", (plan_hash,)).fetchone() == (1,)
        print("PASS verified owner receipt released reinstallation gate and preserved other organizations and plugins")
    elif step == "purge-fresh-scope":
        with connect(url) as db:
            db.execute("INSERT INTO fp_retained.scope (organization,plugin,scope_id) VALUES (%s,%s,'fresh-install')",
                       (org, plugin))
            db.execute("INSERT INTO fp_retained.record VALUES (%s,%s,'fresh-install','fresh','{}')", (org, plugin))
            assert db.execute("SELECT record_id FROM fp_retained.record WHERE organization=%s AND plugin=%s "
                              "AND scope_id IN ('initial-install','fresh-install')",
                              (org, plugin)).fetchall() == [("fresh",)]
        print("PASS reinstallation created a distinct scope without resurrecting the purged data")
