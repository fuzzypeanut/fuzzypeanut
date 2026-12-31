"""Bridge the existing real identity fixture to the browser test runner."""
from base64 import b32encode, urlsafe_b64encode
import json
import os
import secrets
import signal
from pathlib import Path
import subprocess
import time
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from http.client import HTTPSConnection
from datetime import datetime, timedelta, timezone
from uuid import UUID, uuid4

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, NoEncryption, PrivateFormat, PublicFormat, load_pem_private_key


def configure_browser(folder, origin):
    key = Ed25519PrivateKey.generate()
    der = folder / "shell.der"
    pem = folder / "shell.pub"
    der.write_bytes(key.private_bytes(Encoding.DER, PrivateFormat.PKCS8, NoEncryption()))
    pem.write_bytes(key.public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo))
    oidc = Ed25519PrivateKey.generate()
    (folder/"oidc.pem").write_bytes(oidc.private_bytes(Encoding.PEM,PrivateFormat.PKCS8,NoEncryption()))
    (folder/"oidc.pub").write_bytes(oidc.public_key().public_bytes(Encoding.PEM,PublicFormat.SubjectPublicKeyInfo))
    secondary = Ed25519PrivateKey.generate()
    (folder/"oidc-secondary.pem").write_bytes(secondary.private_bytes(Encoding.PEM,PrivateFormat.PKCS8,NoEncryption()))
    (folder/"oidc-secondary.pub").write_bytes(secondary.public_key().public_bytes(Encoding.PEM,PublicFormat.SubjectPublicKeyInfo))
    delegate = Ed25519PrivateKey.generate()
    (folder/"delegate.pem").write_bytes(delegate.private_bytes(Encoding.PEM,PrivateFormat.PKCS8,NoEncryption()))
    (folder/"delegate.pub").write_bytes(delegate.public_key().public_bytes(Encoding.PEM,PublicFormat.SubjectPublicKeyInfo))
    signer = {"issuer":"fixture-shell-session","keyId":"default","privateKeyFile":str(der)}
    def peer(address):
        return {"origin":address,"caFile":"/fixture/ca.crt"}
    config = {
        "publicOrigin":origin, "administrationOnly":os.environ.get("FP_TEST_ADMIN_SHELL")=="1",
        "applicationOrigin":"https://applications.invalid", "localAuth":peer("https://localhost:8443"),
        "identity":peer("https://localhost:8444"), "sessionKey":signer,
        "registry":peer("https://localhost:8447"), "authorization":peer("https://localhost:8445"),
        "audit":{**peer("https://localhost:8450"), "key":signer},
        "membershipKey":signer, "sessionRevocationKey":signer,
        "federation":{"providers":[{"id":"fixture-oidc",**peer("https://localhost:8449"),
                                    "authorizationOrigin":"https://fp-client:5556"}]},
        "registryKey":signer, "identityKey":signer, "workloads":{},
        "localEnrollment":os.environ.get("FP_TEST_ENROLLMENT")=="1",
        # Ten days from now, so that the administrative Overview names the renewal.
        "certificatesExpireAt":(datetime.now(timezone.utc)+timedelta(days=10)).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }
    trust = {"fixture-shell-session":{"public_key_file":str(pem), "keys":{"default":str(pem)},
                                     "scopes":["identity:inspect","identity:appearance","identity:delegate","identity:revoke"]},
            "fixture-oidc":{"public_key_file":str(folder/"oidc.pub"), "scopes":["identity:establish"]}}
    test_provider_link = os.environ.get("FP_TEST_PROVIDER_LINK") == "1"
    test_provider_activation = os.environ.get("FP_TEST_PROVIDER_ACTIVATION") == "1"
    if os.environ.get("FP_TEST_PROVIDER_MIGRATION") == "1":
        # A second configured adapter (its own Dex client, key and database) as the migration destination.
        assert test_provider_link
        config["federation"]["providers"].append({"id":"fixture-secondary",**peer("https://localhost:8451"),
                                                  "authorizationOrigin":"https://fp-client:5556"})
        config["federation"]["accountMigration"] = True
        trust["fixture-oidc"]["scopes"].append("identity:migrate-federated-account")
        trust["fixture-secondary"] = {"public_key_file":str(folder/"oidc-secondary.pub"),
            "scopes":["identity:establish","identity:link-federated-account","identity:unlink-federated-account",
                      "identity:migrate-federated-account"]}
    if test_provider_activation:
        assert test_provider_link
        config["federation"]["providerAdministration"] = True
        trust["fixture-oidc"]["scopes"].append("identity:record-provider-test")
    if test_provider_link:
        assert os.environ.get("FP_TEST_PROVIDER_POLICY") == "1"
        config["federation"]["accountLinking"] = True
        config["federation"]["accountUnlinking"] = True
        trust["fixture-oidc"]["scopes"].append("identity:link-federated-account")
        trust["fixture-oidc"]["scopes"].append("identity:unlink-federated-account")
    if any(os.environ.get(flag) == "1" for flag in ("FP_TEST_ACCOUNT_ADMIN","FP_TEST_PROTECTED_ROLES","FP_TEST_PROVIDER_POLICY")):
        account_key = Ed25519PrivateKey.generate()
        private = folder/"accounts.der"
        private.write_bytes(account_key.private_bytes(Encoding.DER, PrivateFormat.PKCS8, NoEncryption()))
        public = folder/"accounts.pub"
        public.write_bytes(account_key.public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo))
        config["accountAdministrationKey"] = {"issuer":"fixture-account-admin","keyId":"default","privateKeyFile":str(private)}
        config["accountRoleAdministration"] = os.environ.get("FP_TEST_PROTECTED_ROLES") == "1"
        config["authenticationPolicyAdministration"] = os.environ.get("FP_TEST_PROVIDER_POLICY") == "1"
        trust["fixture-account-admin"] = {"keys":{"default":str(public)},"scopes":["identity:administer-accounts"]}
        if config["authenticationPolicyAdministration"]:
            trust["fixture-account-admin"]["scopes"].extend([
                "identity:administer-provider-policy","identity:administer-server-provider-policy"])
            if test_provider_activation:
                trust["fixture-account-admin"]["scopes"].append("identity:activate-provider")
    if any(os.environ.get(flag) == "1" for flag in ("FP_TEST_PLUGIN_DISABLE", "FP_TEST_SOURCE_TRUST", "FP_TEST_SOURCE_INSTALL", "FP_TEST_PROVIDER_SWITCH",
                                                       "FP_TEST_APPLICATION_ACCESS", "FP_TEST_GROUP_MEMBERSHIP")):
        registry_admin = Ed25519PrivateKey.generate()
        private = folder/"registry-admin.der"
        private.write_bytes(registry_admin.private_bytes(Encoding.DER,PrivateFormat.PKCS8,NoEncryption()))
        (folder/"registry-admin.pub").write_bytes(
            registry_admin.public_key().public_bytes(Encoding.PEM,PublicFormat.SubjectPublicKeyInfo))
        config["registryCatalogKey"] = {"issuer":"fixture-registry-admin","keyId":"default","privateKeyFile":str(private)}
        if os.environ.get("FP_TEST_PLUGIN_UNINSTALL") == "1" or os.environ.get("FP_TEST_SOURCE_INSTALL") == "1":
            config["registryUninstallTarget"] = "compose"
        if any(os.environ.get(flag) == "1" for flag in ("FP_TEST_PLUGIN_ADMISSION", "FP_TEST_SOURCE_INSTALL", "FP_TEST_PROVIDER_SWITCH")):
            config["registryPackageAdmission"] = True
    (folder/"gateway.json").write_text(json.dumps(config))
    return trust


def export_adapter(target, environment):
    """Write one OIDC adapter's runtime files and adapter.env for a Pod that mounts them at /run/fp."""
    target.mkdir(parents=True, mode=0o700)
    def export(source):
        source = Path(source)
        content = source.read_text()
        if source.name == "oidc-profiles.json":
            catalog = json.loads(content)
            for endpoint in catalog["endpoints"].values():
                if "caFile" in endpoint:
                    endpoint["caFile"] = export(endpoint["caFile"])
            catalog["credentials"] = {name:export(path) for name, path in catalog["credentials"].items()}
            content = json.dumps(catalog)
        (target/source.name).write_text(content.replace("/fixture/ca.crt","/run/fp/ca.crt"))
        return f"/run/fp/{source.name}"
    for name in ("tls.crt","tls.key"):
        export(Path("/run/fp")/name)
    lines = []
    for name, value in environment.items():
        if name.startswith("FP_TEST_") or not name.startswith("FP_"):
            continue
        if name.endswith("_FILE"):
            value = export(value)
        elif name == "FP_IDENTITY_ORIGIN":
            value = value.replace("localhost","fp-client")
        lines.append(f"{name}={value}\n")
    (target/"adapter.env").write_text("".join(lines))


def verify_client_addresses(ctx):
    """The Gateway tells fp_auth who signs in, so one client's failed attempts do not refuse another client."""
    def attempt(address, number):
        connection = HTTPSConnection("localhost", 8446, context=ctx, source_address=(address, 0), timeout=20)
        connection.request("POST", "/api/v1/auth/local/login", json.dumps({"login":f"unknown-{address}-{number}",
            "password":"not-the-password","code":"000000"}), {"Origin":"https://localhost:8446","Content-Type":"application/json",
            "X-FP-Client-Address":"192.0.2.1","X-Forwarded-For":"192.0.2.1"})
        status = connection.getresponse().status
        connection.close()
        return status

    if time.time() % 60 > 40:
        time.sleep(60 - time.time() % 60 + .1)
    replies = [attempt("127.0.0.2", number) for number in range(61)]
    assert replies == [401] * 60 + [429], replies
    assert attempt("127.0.0.3", 0) == 401
    print("PASS sixty failed sign-ins from one client address refuse that address only")


def run_browser(folder, stack, login, password, seed, recovery, actor, local_provider, ctx):
    test_provider_activation = os.environ.get("FP_TEST_PROVIDER_ACTIVATION") == "1"
    provider_actions = ("platform.authentication.providers.configure","platform.authentication.providers.activate")
    test_provider_link = os.environ.get("FP_TEST_PROVIDER_LINK") == "1"
    test_uninstall = os.environ.get("FP_TEST_PLUGIN_UNINSTALL") == "1"
    test_admission = os.environ.get("FP_TEST_PLUGIN_ADMISSION") == "1"
    workspace_k3s = os.environ.get("FP_TEST_WORKSPACE_K3S") == "1"
    kubernetes = workspace_k3s or os.environ.get("FP_TEST_ADMIN_K3S") == "1"
    listen = "0.0.0.0" if kubernetes else "127.0.0.1"
    def database(service, ordinal, role):
        password = Path(f"/fixture/{ordinal}-{role}").read_text().strip()
        file = folder / f"{service}-{role}"
        file.write_text(f"postgresql://fp_{service}_{role}:{password}@postgres/fp_{service}?sslrootcert=/fixture/ca.crt")
        return str(file)

    def admin(service, ordinal, *arguments):
        return subprocess.check_output([f"/app/fp-{service}", *arguments],
            env=dict(os.environ, FP_DATABASE_URL_FILE=database(service, ordinal, "migration")), text=True)

    issuer = "https://fp-client:5556/dex"
    provider = "fixture-oidc"
    dex_user = b"08a8684b-db88-4b73-90a9-3cd1661f5466"
    subject = urlsafe_b64encode(bytes((10, len(dex_user))) + dex_user + b"\x12\x05local").decode().rstrip("=")
    admin("identity","first","workload-key","admit","fixture",provider,str(folder/"oidc.pub"))
    if not test_provider_activation:
        admin("identity","first","operator","fixture","add-provider",provider,issuer,provider)
        if not test_provider_link and not (folder/"browser-bootstrap").exists():
            admin("identity","first","operator","fixture","link",provider,subject,actor)
        admin("identity","first","operator","fixture","enable-provider",provider)
    admin("identity","first","operator","fixture","restrict-organization","org-work")
    admin("identity","first","operator","fixture","approve-provider","org-work",local_provider)
    oidc_env = dict(os.environ, FP_OIDC_ISSUER=issuer, FP_OIDC_LISTEN=f"{listen}:8449",
        FP_OIDC_CLIENT_ID="fp-conformance", FP_BROWSER_ORIGIN=os.environ["FP_TEST_BROWSER_ORIGIN"],
        FP_OIDC_CA_FILE="/fixture/ca.crt", FP_IDENTITY_ORIGIN="https://localhost:8444",
        FP_IDENTITY_CA_FILE="/fixture/ca.crt", FP_PROOF_PRIVATE_KEY_FILE=str(folder/"oidc.pem"),
        FP_PROOF_ISSUER=provider, FP_PROVIDER_ID=provider, FP_OIDC_ACCOUNT_LINKING="1" if test_provider_link else "0",
        FP_OIDC_PROVIDER_ADMINISTRATION="1" if test_provider_activation else "0")
    if os.environ.get("FP_TEST_SLOW_PROVIDER") == "1":
        import slow_provider
        os.environ["FP_OIDC_APPROVED_IP"] = slow_provider.serve(os.environ["FP_OIDC_APPROVED_IP"])
        oidc_env["FP_OIDC_APPROVED_IP"] = os.environ["FP_OIDC_APPROVED_IP"]
    wrapper = "/app/fp-oidc-wrapper"
    if os.environ.get("FP_TEST_OIDC_PROFILE_CATALOG") == "1":
        credential = folder/"approved-provider-credential"
        credential.touch(mode=0o600)
        credential.write_text("fixture-profile-credential")
        profile_file = folder/"oidc-profiles.json"
        profiles = {
            "endpoints":{
                "primary":{"issuer":issuer,"address":os.environ["FP_OIDC_APPROVED_IP"],"caFile":"/fixture/ca.crt"},
                "insecure":{"issuer":"http://fp-client:5556/dex","address":os.environ["FP_OIDC_APPROVED_IP"]},
            },
            "credentials":{"calendar-auth":str(credential)},
            "profiles":{"configured":{"endpointRef":"primary","clientId":"fp-conformance","credentialRef":"calendar-auth"},
                        "unapproved":{"endpointRef":"foreign","clientId":"fp-conformance"},
                        "insecure-endpoint":{"endpointRef":"insecure","clientId":"fp-conformance"},
                        "unknown-credential":{"endpointRef":"primary","clientId":"fp-conformance","credentialRef":"missing"}},
        }
        profile_file.write_text(json.dumps(profiles))
        oidc_env.update(FP_OIDC_PROFILE_CATALOG_FILE=str(profile_file),FP_OIDC_PROFILE="configured")
        for rejected in ("unapproved","unknown-credential","insecure-endpoint"):
            result = subprocess.run([wrapper,"validate-config"],env=dict(oidc_env,FP_OIDC_PROFILE=rejected),
                                    capture_output=True)
            assert result.returncode != 0
        # Inline credentials are never accepted by the profile schema.
        invalid_file = folder/"oidc-invalid-profiles.json"
        profiles["profiles"]["configured"]["secret"] = "inline-fixture-value"
        invalid_file.write_text(json.dumps(profiles))
        result = subprocess.run([wrapper,"validate-config"],
                                env=dict(oidc_env,FP_OIDC_PROFILE_CATALOG_FILE=str(invalid_file)),capture_output=True)
        assert result.returncode != 0
        print("PASS OIDC catalog rejected unapproved and insecure endpoints, unknown credential references and inline secrets",flush=True)
    subprocess.run([wrapper,"migrate"], check=True,
        env=dict(oidc_env, FP_DATABASE_URL_FILE=database("oidc_wrapper","first","migration")))
    # With the Gateway on Restricted K3s the provider cases run the adapters there too (run-k3s-admin.sh).
    adapters_k3s = os.environ.get("FP_TEST_ADMIN_K3S") == "1" and os.environ.get("FP_TEST_PROVIDER_POLICY") == "1"
    def run_adapter(name, environment):
        if adapters_k3s:
            export_adapter(Path("/fixture-ready/k3s-oidc")/name, environment)
            return
        process = stack.enter_context(subprocess.Popen([wrapper], env=environment))
        stack.callback(process.terminate)
    run_adapter("primary", dict(oidc_env, FP_DATABASE_URL_FILE=database("oidc_wrapper","first","runtime")))
    if os.environ.get("FP_TEST_PROVIDER_MIGRATION") == "1":
        admin("identity","first","workload-key","admit","fixture","fixture-secondary",str(folder/"oidc-secondary.pub"))
        admin("identity","first","operator","fixture","add-provider","fixture-secondary",issuer,"fixture-secondary")
        admin("identity","first","operator","fixture","enable-provider","fixture-secondary")
        secondary_env = dict(os.environ, FP_OIDC_ISSUER=issuer, FP_OIDC_LISTEN=f"{listen}:8451",
            FP_OIDC_CLIENT_ID="fp-secondary", FP_BROWSER_ORIGIN=os.environ["FP_TEST_BROWSER_ORIGIN"],
            FP_OIDC_CA_FILE="/fixture/ca.crt", FP_IDENTITY_ORIGIN="https://localhost:8444",
            FP_IDENTITY_CA_FILE="/fixture/ca.crt", FP_PROOF_PRIVATE_KEY_FILE=str(folder/"oidc-secondary.pem"),
            FP_PROOF_ISSUER="fixture-secondary", FP_PROVIDER_ID="fixture-secondary", FP_OIDC_ACCOUNT_LINKING="1",
            FP_OIDC_PROVIDER_ADMINISTRATION="1" if test_provider_activation else "0")
        for name in ("FP_OIDC_PROFILE_CATALOG_FILE","FP_OIDC_PROFILE"):
            secondary_env.pop(name, None)
        subprocess.run([wrapper,"migrate"], check=True,
            env=dict(secondary_env, FP_DATABASE_URL_FILE=database("oidc_secondary","first","migration")))
        run_adapter("secondary", dict(secondary_env, FP_DATABASE_URL_FILE=database("oidc_secondary","first","runtime")))
    ordinary = None
    test_actions = os.environ.get("FP_TEST_CONTEXTUAL_ACTIONS") == "1"
    if (os.environ.get("FP_TEST_ADMIN_SHELL") == "1" or test_actions) and not (folder/"browser-bootstrap").exists():
        ordinary = {"login":"ordinary-"+uuid4().hex,"password":secrets.token_urlsafe(32),
                    "recovery":secrets.token_urlsafe(32)}
        ordinary["actor"] = admin("identity","first","operator","fixture","create-user","Ordinary fixture account").strip()
        (folder/"ordinary-password").write_text(ordinary["password"])
        ordinary["secondRecovery"] = secrets.token_urlsafe(32)
        (folder/"ordinary-recovery").write_text(ordinary["recovery"]+"\n"+ordinary["secondRecovery"])
        ordinary_seed = secrets.token_bytes(20)
        (folder/"ordinary-seed").write_text(b32encode(ordinary_seed).decode())
        if any(os.environ.get(mode) == "1" for mode in ("FP_TEST_ROTATE_RECOVERY","FP_TEST_CHANGE_PASSWORD","FP_TEST_PROTECTED_ROLES")):
            ordinary["seed"] = ordinary_seed.hex()
        auth = subprocess.check_output(["/app/fp-auth","operator","add-account",ordinary["login"],
            str(folder/"ordinary-password"),str(folder/"ordinary-seed"),str(folder/"ordinary-recovery")], text=True,
            env=dict(os.environ, FP_DATABASE_URL_FILE=str(folder/"fp_auth-migration"),
                FP_TOTP_KEY_FILE=str(folder/"envelope"))).strip()
        admin("identity","first","operator","fixture","link",local_provider,auth,ordinary["actor"])
    # PRD 0008 AC7: an account whose only binding is the Dex identity of migrate@example.com.
    test_federated = os.environ.get("FP_TEST_FEDERATED_ENROLLMENT") == "1"
    federated_only = None
    if test_federated:
        assert os.environ.get("FP_TEST_ACCOUNT_ADMIN") == "1" and os.environ.get("FP_TEST_ENROLLMENT") == "1"
        assert not test_provider_activation and not test_provider_link
        federated_only = admin("identity","first","operator","fixture","create-user","Federated-only fixture account").strip()
        dex_member = b"6c9b3f1e-6f1d-4a43-9a0b-2b8f7b3e9c21"
        member_subject = urlsafe_b64encode(bytes((10, len(dex_member))) + dex_member + b"\x12\x05local").decode().rstrip("=")
        admin("identity","first","operator","fixture","link",provider,member_subject,federated_only)
    test_protected_roles = os.environ.get("FP_TEST_PROTECTED_ROLES") == "1"
    test_provider_policy = os.environ.get("FP_TEST_PROVIDER_POLICY") == "1"
    if test_provider_policy:
        config_path = folder/"gateway.json"
        config_path.write_text(json.dumps(dict(json.loads(config_path.read_text()),localProviderId=local_provider)))
    test_accounts = os.environ.get("FP_TEST_ACCOUNT_ADMIN") == "1" or test_protected_roles or test_provider_policy
    if test_accounts:
        admin("identity","first","workload-key","admit","fixture","fixture-account-admin",str(folder/"accounts.pub"))
        admin("identity","first","operator","fixture","admit-account-administrator",actor)
    if test_protected_roles:
        backup = admin("identity","first","operator","fixture","create-user","Backup operator account").strip()
        admin("identity","first","operator","fixture","admit-account-administrator",backup)
        ordinary["backupAdministrator"] = backup
    auth_trust = folder/"membership-trust.json"
    # PRD 0102: the Registry reports what happens to a plugin's permissions.
    reporter = Ed25519PrivateKey.generate()
    (folder/"registry-permissions.pem").write_bytes(
        reporter.private_bytes(Encoding.PEM,PrivateFormat.PKCS8,NoEncryption()))
    (folder/"registry-permissions.pub").write_bytes(
        reporter.public_key().public_bytes(Encoding.PEM,PublicFormat.SubjectPublicKeyInfo))
    auth_trust.write_text(json.dumps({"fixture-registry-permissions":{
        "keys":{"default":str(folder/"registry-permissions.pub")},"scopes":["authorization:permission-lifecycle"]},
        "fixture-shell-session":{
        "keys":{"default":str(folder/"shell.pub")},"scopes":["authorization:list-organizations"]},
        "fixture-delegate":{"public_key_file":str(folder/"delegate.pub"),"scopes":["authorization:check"]}}))
    ceiling = folder/"ceiling.json"
    test_removal = ordinary is not None and os.environ.get("FP_TEST_GROUP_REMOVAL") == "1"
    test_membership = os.environ.get("FP_TEST_GROUP_MEMBERSHIP") == "1"
    test_access = os.environ.get("FP_TEST_APPLICATION_ACCESS") == "1"
    test_plugin_disable = os.environ.get("FP_TEST_PLUGIN_DISABLE") == "1"
    # PRD 0031 increment 5: only org-household grants the administrator platform.sources.manage.
    test_sources = os.environ.get("FP_TEST_SOURCE_TRUST") == "1"
    manage_sources = "platform.sources.manage"
    # PRD 0031 increment 6: org-household grants the administrator plugin installation and upgrade, and the ceiling
    # lets installers admit an installed plugin's own actions.
    test_source_install = os.environ.get("FP_TEST_SOURCE_INSTALL") == "1"
    # PRD 0054. org-household grants the administrator provider management and both fixture providers' routes.
    test_switch = os.environ.get("FP_TEST_PROVIDER_SWITCH") == "1"
    manage_providers = "platform.providers.manage"
    provider_routes = (("org.fuzzypeanut.provider","read","calendar"), ("org.fuzzypeanut.mirror","read","calendar"),
                       ("org.fuzzypeanut.mirror","configure","settings"), ("org.fuzzypeanut.assistant","read","calendar"),
                       ("org.fuzzypeanut.assistant","configure","settings"))
    install_actions = ("platform.plugins.install", "platform.plugins.upgrade")
    disable_plugin = "platform.plugins.disable"
    manage_access = "platform.application-access.manage"
    manage_provider_policy = "platform.organizations.authentication.manage"
    manage_members = "platform.groups.members.manage"
    test_server_settings = os.environ.get("FP_TEST_SERVER_SETTINGS") == "1"
    manage_server = "platform.settings.server.manage"
    manage_organization = "platform.settings.organization.manage"
    diagnose = "platform.settings.diagnose"
    test_profile = os.environ.get("FP_TEST_ORGANIZATION_PROFILE") == "1"
    manage_profile = "platform.organizations.profile.manage"
    test_members = os.environ.get("FP_TEST_ORGANIZATION_MEMBERS") == "1"
    remove_member = "platform.organizations.members.remove"
    test_add = os.environ.get("FP_TEST_ORGANIZATION_ADD") == "1"
    add_member = "platform.organizations.members.add"
    if test_add:
        disabled = admin("identity","first","operator","fixture","create-user","Disabled fixture account").strip()
        admin("identity","first","operator","fixture","disable-user",disabled)
        ordinary["disabled"] = disabled
    actions = ["org.fuzzypeanut.calendar.read","platform.audit.read","platform.groups.create"]
    if any(os.environ.get(flag) == "1" for flag in ("FP_TEST_OPTIONAL_BINDINGS", "FP_TEST_APP_NAVIGATION", "FP_TEST_CONTEXTUAL_ACTIONS")):
        actions.append("org.fuzzypeanut.provider.read")
    if test_removal:
        actions.append("platform.groups.remove")
    if test_membership:
        actions.append(manage_members)
        actions.append("platform.groups.permissions.read")
    if test_access:
        actions.append(manage_access)
        # Inside both ceilings but not granted to the administrator: widening edits must be refused.
        actions.append("org.fuzzypeanut.calendar.write")
    if test_provider_policy:
        actions.append(manage_provider_policy)
    if test_provider_activation:
        actions.extend(provider_actions)
    if test_plugin_disable:
        actions.append(disable_plugin)
    if test_uninstall:
        actions.append("platform.plugins.uninstall")
    if test_admission or test_source_install:
        actions.append("platform.plugins.admit")
    if test_sources:
        actions.append(manage_sources)
    if test_source_install:
        # PRD 0102: the plugin is also disabled, uninstalled and installed again, and its access is managed.
        actions.extend([*install_actions, disable_plugin, "platform.plugins.uninstall", manage_access])
    if test_switch:
        actions.extend([manage_providers, *(f"{owner}.{action}" for owner, action, _ in provider_routes)])
    if test_server_settings or test_provider_policy or test_switch:
        actions.append(manage_server)
    if test_switch:
        actions.append(manage_organization)
    if test_server_settings:
        actions.extend([manage_organization, diagnose, "org.fuzzypeanut.calendar.write"])
    if test_profile or test_server_settings:
        actions.append(manage_profile)
    if test_members:
        actions.append(remove_member)
    if test_add:
        actions.append(add_member)
    ceiling.write_text(json.dumps({"allow":actions,
        **({"applicationActions":"administrator-approved"} if test_source_install else {})}))
    admin("authorization", "second", "migrate")
    admin("authorization", "second", "workload-key", "admit", "fixture", "fixture-shell-session", str(folder/"shell.pub"))
    admin("authorization", "second", "workload-key", "admit", "fixture", "fixture-delegate", str(folder/"delegate.pub"))
    admin("authorization", "second", "workload-key", "admit", "fixture", "fixture-registry-permissions",
          str(folder/"registry-permissions.pub"))
    policy = folder/"policy.json"
    permission = "org.fuzzypeanut.calendar.read"
    for organization, eligible in (("org-household", True), ("org-work", True), ("org-unrelated", False)):
        entitlements = [{"actorId":actor,"effect":"allow","action":permission,
            "resource":{"organizationId":organization,"owner":"org.fuzzypeanut.calendar","type":"platform.route",
                        "id":"calendar","capabilityVersion":"1.0.0"}}] if organization == "org-household" else []
        scopes = [permission]
        organization_only = []
        if organization == "org-household":
            if test_server_settings:
                scopes.append("org.fuzzypeanut.calendar.write")
                entitlements.append({"actorId":actor,"effect":"allow","action":"org.fuzzypeanut.calendar.write",
                    "resource":{"organizationId":organization,"owner":"org.fuzzypeanut.calendar","type":"platform.route",
                                "id":"settings-write","capabilityVersion":"1.0.0"}})
            if any(os.environ.get(flag) == "1" for flag in ("FP_TEST_OPTIONAL_BINDINGS", "FP_TEST_APP_NAVIGATION", "FP_TEST_CONTEXTUAL_ACTIONS")):
                scopes.append("org.fuzzypeanut.provider.read")
                entitlements.append({"actorId":actor,"effect":"allow","action":"org.fuzzypeanut.provider.read",
                    "resource":{"organizationId":organization,"owner":"org.fuzzypeanut.provider","type":"platform.route",
                                "id":"calendar","capabilityVersion":"1.0.0"}})
            scopes.append("platform.audit.read")
            scopes.append("platform.groups.create")
            entitlements.append({"actorId":actor,"effect":"allow","action":"platform.groups.create",
                "resource":{"organizationId":organization,"owner":"fp.authorization","type":"platform.organization",
                            "id":organization,"capabilityVersion":"1.0.0"}})
            entitlements.append({"actorId":actor,"effect":"allow","action":"platform.audit.read",
                "resource":{"organizationId":organization,"owner":"fp.audit","type":"platform.audit",
                            "id":"records","capabilityVersion":"1.0.0"}})
        members = {actor:{"scopes":{"allow":scopes}}} if eligible else {}
        if ordinary and not test_add and organization == "org-household":
            members[ordinary["actor"]] = {"scopes":{}}
            if test_actions:
                # PRD 0042 CA-3: the ordinary member may open the host but not the action's provider.
                members[ordinary["actor"]] = {"scopes":{"allow":[permission]}}
                entitlements.append({"actorId":ordinary["actor"],"effect":"allow","action":permission,
                    "resource":{"organizationId":organization,"owner":"org.fuzzypeanut.calendar","type":"platform.route",
                                "id":"calendar","capabilityVersion":"1.0.0"}})
        groups = {}
        if test_plugin_disable and organization == "org-household":
            scopes.append(disable_plugin)
            entitlements.append({"actorId":actor,"effect":"allow","action":disable_plugin,
                "resource":{"organizationId":organization,"owner":"fp.authorization","type":"platform.organization",
                            "id":organization,"capabilityVersion":"1.0.0"}})
        if test_uninstall and organization == "org-household":
            scopes.append("platform.plugins.uninstall")
            entitlements.append({"actorId":actor,"effect":"allow","action":"platform.plugins.uninstall",
                "resource":{"organizationId":organization,"owner":"fp.authorization","type":"platform.organization",
                            "id":organization,"capabilityVersion":"1.0.0"}})
        if (test_admission or test_source_install) and organization == "org-household":
            scopes.append("platform.plugins.admit")
            entitlements.append({"actorId":actor,"effect":"allow","action":"platform.plugins.admit",
                "resource":{"organizationId":organization,"owner":"fp.authorization","type":"platform.organization",
                            "id":organization,"capabilityVersion":"1.0.0"}})
        if test_source_install and organization == "org-household":
            for name in (*install_actions, disable_plugin, "platform.plugins.uninstall"):
                scopes.append(name)
                entitlements.append({"actorId":actor,"effect":"allow","action":name,
                    "resource":{"organizationId":organization,"owner":"fp.authorization","type":"platform.organization",
                                "id":organization,"capabilityVersion":"1.0.0"}})
            groups = {**groups, "household-members":{}}
        if test_source_install and organization in ("org-household", "org-work"):
            scopes.append(manage_access)
            entitlements.append({"actorId":actor,"effect":"allow","action":manage_access,
                "resource":{"organizationId":organization,"owner":"fp.authorization","type":"platform.organization",
                            "id":organization,"capabilityVersion":"1.0.0"}})
        if test_sources and organization == "org-household":
            scopes.append(manage_sources)
            entitlements.append({"actorId":actor,"effect":"allow","action":manage_sources,
                "resource":{"organizationId":organization,"owner":"fp.authorization","type":"platform.organization",
                            "id":organization,"capabilityVersion":"1.0.0"}})
        if test_switch and organization == "org-household":
            for name, owner, kind, target in (*((name,"fp.authorization","platform.organization",organization)
                    for name in (manage_providers, manage_server, manage_organization)),
                    *((f"{owner}.{action}",owner,"platform.route",route) for owner, action, route in provider_routes)):
                scopes.append(name)
                entitlements.append({"actorId":actor,"effect":"allow","action":name,
                    "resource":{"organizationId":organization,"owner":owner,"type":kind,"id":target,
                                "capabilityVersion":"1.0.0"}})
        if test_provider_activation and organization == "org-household":
            scopes.extend(provider_actions)
            for action in provider_actions:
                entitlements.append({"actorId":actor,"effect":"allow","action":action,
                    "resource":{"organizationId":organization,"owner":"fp.authorization","type":"platform.organization",
                                "id":organization,"capabilityVersion":"1.0.0"}})
        if test_provider_policy and organization == "org-household":
            scopes.append(manage_provider_policy)
            entitlements.append({"actorId":actor,"effect":"allow","action":manage_provider_policy,
                "resource":{"organizationId":organization,"owner":"fp.authorization","type":"platform.organization",
                            "id":organization,"capabilityVersion":"1.0.0"}})
        if test_access and organization == "org-household":
            scopes.append(manage_access)
            groups["calendar-reader"] = {"allow":[permission]}
            groups["platform-operators"] = {"allow":[manage_access]}
            groups["self-managed"] = {}
            members[actor]["groupIds"] = ["self-managed"]
            # PRD 0102 PP-02: an ordinary group with a member and no rule of its own.
            groups["readers"] = {}
            members[ordinary["actor"]]["groupIds"] = ["readers"]
            organization_only.append("org.fuzzypeanut.calendar.write")
            entitlements.append({"actorId":actor,"effect":"allow","action":manage_access,
                "resource":{"organizationId":organization,"owner":"fp.authorization","type":"platform.organization",
                            "id":organization,"capabilityVersion":"1.0.0"}})
            entitlements.append({"actorId":ordinary["actor"],"effect":"allow","action":permission,
                "resource":{"organizationId":organization,"owner":"org.fuzzypeanut.calendar","type":"platform.route",
                            "id":"private-calendar","capabilityVersion":"1.0.0"}})
        if test_removal and organization == "org-household":
            scopes.append("platform.groups.remove")
            entitlements.append({"actorId":actor,"effect":"allow","action":"platform.groups.remove",
                "resource":{"organizationId":organization,"owner":"fp.authorization","type":"platform.organization",
                            "id":organization,"capabilityVersion":"1.0.0"}})
            groups = {"disposable":{}, "assigned":{}, "restricted":{"deny":["platform.groups.remove"]}}
            members[ordinary["actor"]]["groupIds"] = ["assigned"]
        if test_membership and organization == "org-household":
            scopes.append(manage_members)
            scopes.append("platform.groups.permissions.read")
            entitlements.append({"actorId":actor,"effect":"allow","action":"platform.groups.permissions.read",
                "resource":{"organizationId":organization,"owner":"fp.authorization","type":"platform.organization",
                            "id":organization,"capabilityVersion":"1.0.0"}})
            entitlements.append({"actorId":actor,"effect":"allow","action":manage_members,
                "resource":{"organizationId":organization,"owner":"fp.authorization","type":"platform.organization",
                            "id":organization,"capabilityVersion":"1.0.0"}})
            groups.update({"helpers":{}, "privileged":{"allow":["platform.audit.read", permission]},
                           "restricted":{"deny":["platform.audit.read"]}})
        # The provider fixture grants both organizations the same action. Only the
        # designated administration organization may exercise it on the server.
        if (test_provider_policy and eligible) or (test_server_settings and organization == "org-household"):
            for action in ([manage_server, manage_organization, diagnose] if test_server_settings and organization == "org-household" else [manage_server]):
                scopes.append(action)
                entitlements.append({"actorId":actor,"effect":"allow","action":action,
                    "resource":{"organizationId":organization,"owner":"fp.authorization","type":"platform.organization",
                                "id":organization,"capabilityVersion":"1.0.0"}})
        if (test_profile or test_server_settings) and organization == "org-household":
            scopes.append(manage_profile)
            entitlements.append({"actorId":actor,"effect":"allow","action":manage_profile,
                "resource":{"organizationId":organization,"owner":"fp.authorization","type":"platform.organization",
                            "id":organization,"capabilityVersion":"1.0.0"}})
        if test_members and organization == "org-household":
            scopes.append(remove_member)
            entitlements.append({"actorId":actor,"effect":"allow","action":remove_member,
                "resource":{"organizationId":organization,"owner":"fp.authorization","type":"platform.organization",
                            "id":organization,"capabilityVersion":"1.0.0"}})
        if test_add and organization == "org-household":
            scopes.append(add_member)
            entitlements.append({"actorId":actor,"effect":"allow","action":add_member,
                "resource":{"organizationId":organization,"owner":"fp.authorization","type":"platform.organization",
                            "id":organization,"capabilityVersion":"1.0.0"}})
        policy.write_text(json.dumps({"organization":{"allow":scopes+organization_only},"groups":groups,"entitlements":entitlements,
                                      "members":members}))
        if test_server_settings and organization != "org-household":
            (folder / (organization + ".json")).write_bytes(policy.read_bytes())
        else:
            admin("authorization", "second", "install-policy", "fixture", organization, "0", str(policy))
    admin("registry", "third", "catalog", "migrate")
    for organization in ("org-household", "org-work"):
        admin("registry", "third", "catalog", "controller-key", "admit-gateway",
              "fixture-shell-session", organization, "default", str(folder/"shell.pub"))
    from module_fixture import prepare
    servers, enable, disable, disable_optional, activate_provider = prepare(folder, admin, Path(database("registry","third","migration")).read_text())
    for server in servers:
        stack.callback(server.server_close)
        stack.callback(server.shutdown)
    if test_server_settings:
        enable()
    if test_plugin_disable:
        admin("registry","third","catalog","controller-key","admit-admin",
            "fixture-registry-admin","org-household","default",str(folder/"registry-admin.pub"))
        enable()
        from psycopg import connect
        with connect(Path(database("registry","third","migration")).read_text()) as db:
            assert db.execute("""SELECT count(*) FROM registry_eligible_activation
                WHERE organization='org-household' AND plugin='org.fuzzypeanut.calendar'""").fetchone()[0] == 1
    if test_switch or test_access or test_membership:
        enable()
    if (test_sources or test_source_install or test_switch or test_access or test_membership) and not test_plugin_disable:
        admin("registry","third","catalog","controller-key","admit-admin",
            "fixture-registry-admin","org-household","default",str(folder/"registry-admin.pub"))
    if test_source_install:
        admin("registry","third","catalog","controller-key","admit-admin",
            "fixture-registry-admin","org-work","default",str(folder/"registry-admin.pub"))
        from source_fixture import prepare as prepare_source
        (folder/"sources").mkdir()
        (folder/"source-blobs").mkdir()
        # The catalog commands, the fetcher and the serving Registry resolve local sources under one root.
        os.environ["FP_SOURCES_ROOT"] = str(folder/"sources")
        publish_second, activate_source, unstaged, prepare_admission, clean_source, publish_third = prepare_source(folder, admin,
            Path(database("registry","third","migration")).read_text(), folder/"sources")
        fetcher = stack.enter_context(subprocess.Popen(["/app/fp-registry", "watch-fetches"], env=dict(os.environ,
            FP_DATABASE_URL_FILE=database("registry","third","runtime"), FP_SOURCES_ROOT=str(folder/"sources"),
            FP_REGISTRY_PACKAGE_BLOBS=str(folder/"source-blobs"))))
        stack.callback(fetcher.terminate)
    # The Registry's own Audit writer key for source and publisher-trust administration events.
    registry_writer = Ed25519PrivateKey.generate()
    (folder/"registry-audit.pem").write_bytes(registry_writer.private_bytes(Encoding.PEM,PrivateFormat.PKCS8,NoEncryption()))
    (folder/"registry-audit.pub").write_bytes(
        registry_writer.public_key().public_bytes(Encoding.PEM,PublicFormat.SubjectPublicKeyInfo))
    writer = Ed25519PrivateKey.generate()
    writer_file = folder/"audit-writer.pub"
    writer_file.write_bytes(writer.public_key().public_bytes(Encoding.PEM,PublicFormat.SubjectPublicKeyInfo))
    audit_trust = folder/"audit-trust.json"
    audit_trust.write_text(json.dumps({"fixture-shell-session":{
        "keys":{"default":str(folder/"shell.pub")},"scopes":["audit:read","audit:diagnosis","audit:own-diagnoses"]},
        "fixture-audit-writer":{"public_key_file":str(writer_file),"scopes":["audit:write"]},
        "fixture-registry-audit":{"keys":{"default":str(folder/"registry-audit.pub")},"scopes":["audit:write"]}}))
    admin("audit","second","migrate")
    admin("audit","second","workload-key","admit","fixture","fixture-shell-session",str(folder/"shell.pub"))
    admin("audit","second","workload-key","admit","fixture","fixture-audit-writer",str(writer_file))
    admin("audit","second","workload-key","admit","fixture","fixture-registry-audit",str(folder/"registry-audit.pub"))
    audit = stack.enter_context(subprocess.Popen(["/app/fp-audit"], env=dict(os.environ,
        FP_AUDIT_LISTEN=f"{listen}:8450", FP_DATABASE_URL_FILE=database("audit","second","runtime"),
        FP_WORKLOAD_TRUST_FILE=str(audit_trust))))
    stack.callback(audit.terminate)
    for _ in range(80):
        try:
            with urlopen("https://localhost:8450/health/ready", context=ctx, timeout=1) as response:
                assert response.status == 200
                break
        except URLError:
            assert audit.poll() is None
            time.sleep(.05)
    else:
        raise AssertionError("audit service did not become ready")

    # Seed distinct real ledger records through the admitted audit writer.
    from module_fixture import encoded
    for organization in ("org-household", "org-work"):
        now = int(time.time())
        record = {"id":str(uuid4()),"organizationId":organization,"actorId":actor,
                  "action":"fixture.verified","outcome":"success","target":organization,
                  "occurredAt":datetime.now(timezone.utc).isoformat(),"requestId":str(uuid4())}
        claims = {"iss":"fixture-audit-writer","sub":actor,"aud":"fp.audit","scope":"audit:write",
                  "jti":str(uuid4()),"organization_id":organization,"iat":now,"nbf":now,"exp":now+4,
                  "action":record["action"],"target":record["target"],"event_id":record["id"]}
        content = ".".join(encoded(json.dumps(item).encode()) for item in ({"alg":"EdDSA"},claims))
        token = content+"."+encoded(writer.sign(content.encode()))
        req = Request("https://localhost:8450/api/v1/audit/records", json.dumps(record).encode(), {
            "Authorization":"Bearer "+token,"Content-Type":"application/json"})
        with urlopen(req, context=ctx, timeout=2) as response:
            assert response.status == 201
    authorization = stack.enter_context(subprocess.Popen(["/app/fp-authorization"], env=dict(os.environ,
        FP_AUTHORIZATION_LISTEN=f"{listen}:8445", FP_DATABASE_URL_FILE=database("authorization","second","runtime"),
        FP_WORKLOAD_TRUST_FILE=str(auth_trust), FP_INSTALLATION_CEILING_FILE=str(ceiling),
        FP_DELEGATION_ISSUER="fixture-delegate",
        **({"FP_SETTINGS_ADMIN_ORGANIZATION":"org-household", "FP_SETTINGS_GATEWAY_ISSUER":"fixture-shell-session"}
           if test_server_settings or test_provider_policy or test_switch else {}))))
    stack.callback(authorization.terminate)
    def resume_authorization():
        if authorization.poll() is None:
            authorization.send_signal(signal.SIGCONT)
    stack.callback(resume_authorization)

    def pause_authorization():
        authorization.send_signal(signal.SIGSTOP)
        Path("/fixture-ready/authorization-paused").touch()

    def restore_authorization():
        resume_authorization()
        Path("/fixture-ready/authorization-resumed").touch()

    registry = stack.enter_context(subprocess.Popen(["/app/fp-registry", "serve-handoff"], env=dict(os.environ,
        FP_REGISTRY_LISTEN=f"{listen}:8447", FP_DATABASE_URL_FILE=database("registry","third","runtime"),
        FP_REGISTRY_PACKAGE_BLOBS=str(folder/"source-blobs") if test_source_install else
            str(folder/"blobs") if test_admission or test_actions or test_switch else "",
        FP_REGISTRY_PACKAGE_ARCH="amd64" if test_admission or test_source_install else "",
        FP_SOURCES_ROOT=str(folder/"sources"), **({"FP_REGISTRY_NATIVE_INSTALL_TARGET":"compose"} if test_source_install else {}),
        FP_AUTHORIZATION_ORIGIN="https://localhost:8445", FP_AUTHORIZATION_CA_FILE="/fixture/ca.crt",
        FP_AUTHORIZATION_ISSUER="fixture-registry-permissions",
        FP_AUTHORIZATION_KEY_FILE=str(folder/"registry-permissions.pem"),
        FP_AUDIT_ORIGIN="https://localhost:8450", FP_AUDIT_CA_FILE="/fixture/ca.crt",
        FP_AUDIT_ISSUER="fixture-registry-audit", FP_AUDIT_KEY_FILE=str(folder/"registry-audit.pem"))))
    stack.callback(registry.terminate)
    started = time.monotonic()
    gateway = stack.enter_context(subprocess.Popen(["/app/fp-gateway"], env=dict(os.environ,
        FP_GATEWAY_LISTEN="127.0.0.1:8446", FP_GATEWAY_CONFIG_FILE=str(folder/"gateway.json"),
        FP_SHELL_DIST="/shell-dist", FP_FRONTEND_BLOBS=str(folder/"blobs"))))
    stack.callback(gateway.terminate)
    for _ in range(80):
        assert gateway.poll() is None
        try:
            with urlopen("https://localhost:8446/", context=ctx, timeout=1) as response:
                assert response.status == 200
                break
        except URLError:
            time.sleep(.05)
    else:
        raise AssertionError("shell ingress did not become ready")
    if test_switch:
        # The workspace Gateway beside the administrative one, with no administration key. Both use this host, so the
        # browser's host-only session cookie reaches both ports.
        workspace = json.loads((folder/"gateway.json").read_text())
        for name in ("administrationOnly","applicationOrigin","registryCatalogKey","registryPackageAdmission"):
            workspace.pop(name, None)
        workspace["publicOrigin"] = "https://localhost:8452"
        (folder/"workspace-gateway.json").write_text(json.dumps(workspace))
        second = stack.enter_context(subprocess.Popen(["/app/fp-gateway"], env=dict(os.environ,
            FP_GATEWAY_LISTEN="127.0.0.1:8452", FP_GATEWAY_CONFIG_FILE=str(folder/"workspace-gateway.json"),
            FP_SHELL_DIST="/shell-dist", FP_FRONTEND_BLOBS=str(folder/"blobs"))))
        stack.callback(second.terminate)
        time.sleep(.5)
        assert second.poll() is None

    def record_consumer():
        # What a rebuild or a new activation of the consumer would change.
        from psycopg import connect
        with connect(Path(database("registry","third","migration")).read_text()) as db:
            row = db.execute("""SELECT a.candidate,r.request_id,r.activated_at::text,o.generation
                FROM registry_active a JOIN registry_runtime_activation r USING (organization,plugin)
                JOIN registry_organization o USING (organization)
                WHERE a.organization='org-household' AND a.plugin='org.fuzzypeanut.calendar'""").fetchone()
        Path("/fixture-ready/consumer.tmp").write_text(json.dumps(row))
        Path("/fixture-ready/consumer.tmp").replace("/fixture-ready/consumer.json")

    def install_assistant():
        activate_provider()
        Path("/fixture-ready/assistant-installed").touch()

    def stop_mirror():
        servers[1].shutdown()
        servers[1].server_close()
        Path("/fixture-ready/mirror-stopped").touch()

    print(f"MEASURE Shell Gateway startup to HTTPS page {(time.monotonic()-started)*1000:.1f}ms")
    idle_seconds = 1
    stat = Path(f"/proc/{gateway.pid}/stat")
    def process_ticks():
        fields = stat.read_text().split(") ", 1)[1].split()
        return int(fields[11]) + int(fields[12])
    before = process_ticks()
    time.sleep(idle_seconds)
    elapsed_cpu = (process_ticks()-before)/os.sysconf("SC_CLK_TCK")
    status = Path(f"/proc/{gateway.pid}/status").read_text().splitlines()
    rss = next(line for line in status if line.startswith("VmRSS:")).split()[1]
    print(f"MEASURE Shell Gateway idle RSS {rss} KiB, CPU {elapsed_cpu:.3f}s over {idle_seconds}s")
    def connect_source():
        """A confirmed connection of Notes to another application (PRD 0100). The second time it must have returned with the
        second installation, and it ends."""
        from psycopg import connect
        with connect(Path(database("authorization","second","migration")).read_text()) as db:
            found = db.execute("""SELECT service_grant_status(g),consumer_installation FROM service_grant g
                WHERE organization_id='org-household' AND consumer='org.example.notes'""").fetchall()
            if found:
                assert found == [("active",2)], found
                db.execute("DELETE FROM service_grant WHERE organization_id='org-household' AND consumer='org.example.notes'")
                print("PASS the connection of the uninstalled plugin returned with the same answer", flush=True)
            else:
                db.execute("""INSERT INTO service_grant(grant_id,organization_id,created_by,request_id,consumer,provider,interface,
                    major,destination_id,directions,consumer_installation,provider_installation,state,confirmed_at,confirmed_by)
                    SELECT gen_random_uuid(),'org-household',who,gen_random_uuid(),'org.example.notes','org.example.desk',
                        'fp.mail.receiver',1,'queue',ARRAY['call'],1,1,'active',clock_timestamp(),who
                    FROM gen_random_uuid() who""")
    def revoke_groups():
        from psycopg import connect
        with connect(Path(database("authorization","second","migration")).read_text()) as db:
            revision, snapshot = db.execute(
                "SELECT revision,snapshot FROM organization_policy WHERE organization_id='org-household'"
            ).fetchone()
            receipts = db.execute("SELECT count(*) FROM group_create_receipt WHERE organization_id='org-household'").fetchone()[0]
            attributed = db.execute(
                """SELECT count(*) FROM group_create_receipt r JOIN policy_operator_journal j
                   USING (organization_id,revision) WHERE r.organization_id='org-household' AND j.actor=r.actor::text"""
            ).fetchone()[0]
            group_ids = set(snapshot["groups"])
            assert receipts == attributed == 3
            assert {"household-helpers","reviewers"} <= group_ids
            assert len(group_ids & {"parallel-one","parallel-two"}) == 1
            if test_removal:
                assert {"assigned","restricted"} <= group_ids and "disposable" not in group_ids
                removed = db.execute("""SELECT count(*) FROM group_remove_receipt r JOIN policy_operator_journal j
                    USING (organization_id,revision) WHERE r.organization_id='org-household'
                    AND j.actor=r.actor::text AND r.group_id='disposable'""").fetchone()[0]
                assert removed == 1
                print("PASS exactly one removal was journaled with the canonical actor")
        snapshot["entitlements"] = [rule for rule in snapshot["entitlements"] if rule["action"] not in ("platform.groups.create", "platform.groups.remove")]
        policy.write_text(json.dumps(snapshot))
        admin("authorization", "second", "install-policy", "fixture", "org-household", str(revision), str(policy))
        with connect(Path(database("authorization","second","migration")).read_text()) as db:
            timestamp = db.execute(
                """SELECT floor(extract(epoch FROM occurred_at)*1000)::bigint FROM policy_operator_journal
                   WHERE organization_id='org-household' AND revision=%s""",(revision + 1,)).fetchone()[0]
        marker = Path("/fixture-ready/revocation.tmp")
        marker.write_text(str(timestamp))
        marker.replace("/fixture-ready/revocation-ms")
        print("PASS exactly three durable group receipts match the actor-attributed journal")
    def install_provider():
        # PRD 0042 CA-2: the provider's runtime activation, timed by the Registry's own record of it.
        activate_provider()
        from psycopg import connect
        with connect(Path(database("registry","third","migration")).read_text()) as db:
            activated = db.execute("""SELECT floor(extract(epoch FROM activated_at)*1000)::bigint
                FROM registry_runtime_activation WHERE organization='org-household'
                AND plugin='org.fuzzypeanut.provider'""").fetchone()[0]
        marker = Path("/fixture-ready/provider-activation.tmp")
        marker.write_text(str(activated))
        marker.replace("/fixture-ready/provider-activation-ms")
    def revoke_provider():
        # PRD 0042 CA-6: the administrator loses the provider entitlement; the time is the policy journal entry.
        from psycopg import connect
        with connect(Path(database("authorization","second","migration")).read_text()) as db:
            revision, snapshot = db.execute(
                "SELECT revision,snapshot FROM organization_policy WHERE organization_id='org-household'"
            ).fetchone()
        snapshot["entitlements"] = [rule for rule in snapshot["entitlements"]
                                    if rule["action"] != "org.fuzzypeanut.provider.read"]
        policy.write_text(json.dumps(snapshot))
        admin("authorization", "second", "install-policy", "fixture", "org-household", str(revision), str(policy))
        with connect(Path(database("authorization","second","migration")).read_text()) as db:
            timestamp = db.execute(
                """SELECT floor(extract(epoch FROM occurred_at)*1000)::bigint FROM policy_operator_journal
                   WHERE organization_id='org-household' AND revision=%s""",(revision + 1,)).fetchone()[0]
        marker = Path("/fixture-ready/provider-revocation.tmp")
        marker.write_text(str(timestamp))
        marker.replace("/fixture-ready/provider-revocation-ms")
    state = Path("/fixture-ready")
    def check_access(expected):
        signer = load_pem_private_key((folder/"delegate.pem").read_bytes(),password=None)
        now = int(time.time())
        org = "org-household"
        resource = {"organizationId":org,"owner":"org.fuzzypeanut.calendar","type":"platform.route",
                    "id":"calendar","capabilityVersion":"1.0.0"}
        claims = {"iss":"fixture-delegate","aud":"fp.authorization","sub":ordinary["actor"],
                  "iat":now,"nbf":now,"exp":now+4,"jti":str(uuid4()),"scope":"authorization:check",
                  "organization_id":org,"action":permission,"resource_owner":resource["owner"],
                  "resource_type":resource["type"],"resource_id":resource["id"],"capability_version":"1.0.0"}
        signed = ".".join(encoded(json.dumps(item).encode()) for item in ({"alg":"EdDSA"},claims))
        proof = signed+"."+encoded(signer.sign(signed.encode()))
        payload = {"organizationId":org,"action":permission,"resource":resource}
        request = Request("https://localhost:8445/api/v1/authorization/check",json.dumps(payload).encode(),
            {"Authorization":"Bearer "+proof,"Content-Type":"application/json"})
        with urlopen(request,context=ctx,timeout=2) as response:
            assert json.load(response)["decision"] == expected
        (state/("application-access-"+expected+"-verified")).touch()
    if kubernetes:
        gateway_config = json.loads((folder/"gateway.json").read_text())
        if not workspace_k3s:
            gateway_config["workloads"] = {}
            if not test_provider_policy:
                gateway_config.pop("federation", None)
        if workspace_k3s or test_provider_policy:
            for adapter in gateway_config["federation"]["providers"]:
                adapter["origin"] = adapter["origin"].replace("localhost", "fp-client")
                adapter["caFile"] = "/run/fp/ca.crt"
        if workspace_k3s:
            for workload in gateway_config["workloads"].values():
                workload["origin"] = workload["origin"].replace("localhost", "fp-client")
                workload["caFile"] = "/run/fp/ca.crt"
                workload["clientIdentityFile"] = "/run/fp/frontend-client.pem"
        for peer_name in ("localAuth","identity","registry","authorization","audit"):
            peer = gateway_config[peer_name]
            peer["origin"] = peer["origin"].replace("localhost", "fp-client")
            peer["caFile"] = "/run/fp/ca.crt"
        for key in ("identityKey","registryKey","sessionKey","sessionRevocationKey","membershipKey"):
            gateway_config[key]["privateKeyFile"] = "/run/fp/shell.der"
        gateway_config["audit"]["key"]["privateKeyFile"] = "/run/fp/shell.der"
        secret = Path("/fixture-ready/k3s")
        secret.mkdir(mode=0o700)
        for name in ("tls.crt","tls.key","ca.crt"):
            (secret/name).write_bytes(Path("/run/fp",name).read_bytes())
        (secret/"shell.der").write_bytes((folder/"shell.der").read_bytes())
        if test_accounts:
            gateway_config["accountAdministrationKey"]["privateKeyFile"] = "/run/fp/accounts.der"
            (secret/"accounts.der").write_bytes((folder/"accounts.der").read_bytes())
        if test_plugin_disable:
            gateway_config["registryCatalogKey"]["privateKeyFile"] = "/run/fp/registry-admin.der"
            (secret/"registry-admin.der").write_bytes((folder/"registry-admin.der").read_bytes())
        (secret/"gateway.json").write_text(json.dumps(gateway_config))
        if workspace_k3s:
            (secret/"frontend-client.pem").write_bytes((folder/"fixture-client.pem").read_bytes())
            public_blobs = state/"k3s-blobs"
            public_blobs.mkdir()
            for blob in (folder/"blobs").iterdir():
                (public_blobs/blob.name).write_bytes(blob.read_bytes())
    credentials = {"login":login,"password":password,"seed":seed.hex(),"recovery":recovery,"actor":actor,"ordinary":ordinary}
    if federated_only:
        credentials["federatedOnly"] = federated_only
    if (folder/"browser-bootstrap").exists():
        credentials["bootstrapInvitation"] = (folder/"browser-bootstrap").read_text()
    (state/"credentials.tmp").write_text(json.dumps(credentials))
    (state/"credentials.tmp").replace(state/"credentials.json")
    for _ in range(600):
        assert gateway.poll() is None
        if test_server_settings:
            for command in ("pause-diagnosis-recording", "restore-diagnosis-recording"):
                if (state / command).exists():
                    (state / command).unlink()
                    trust = json.loads(audit_trust.read_text())
                    scopes = trust["fixture-shell-session"]["scopes"]
                    if command.startswith("pause"):
                        scopes.remove("audit:diagnosis")
                    else:
                        scopes.append("audit:diagnosis")
                    audit_trust.write_text(json.dumps(trust))
                    (state / (command+"-done")).touch()
            restorable = ("restore-managed-server", "restore-managed-read", "restore-managed-write")
            for marker, action in (("revoke-diagnose",diagnose), ("revoke-managed-settings",manage_organization),
                                   ("revoke-managed-server",manage_server), ("restore-managed-server",None),
                                   ("revoke-managed-read",permission), ("restore-managed-read",None),
                                   ("revoke-managed-write","org.fuzzypeanut.calendar.write"), ("restore-managed-write",None)):
                trigger = state / marker
                if not trigger.exists():
                    continue
                trigger.unlink()
                from psycopg import connect
                with connect(Path(database("authorization","second","migration")).read_text()) as db:
                    revision, current = db.execute(
                        "SELECT revision,snapshot FROM organization_policy WHERE organization_id='org-household'"
                    ).fetchone()
                if action is None:
                    current["entitlements"].append(withdrawn_grant)
                else:
                    if ("restore" + marker.removeprefix("revoke")) in restorable:
                        withdrawn_grant, = (e for e in current["entitlements"] if e["action"] == action)
                    current["entitlements"] = [e for e in current["entitlements"] if e["action"] != action]
                policy.write_text(json.dumps(current))
                admin("authorization","second","install-policy","fixture","org-household",str(revision),str(policy))
                if action == diagnose:
                    (state/"diagnose-revoked").touch()
            for tenant in ("org-unrelated", "org-work"):
                trigger = state / ("create-" + tenant)
                if trigger.exists():
                    trigger.unlink()
                    admin("authorization", "second", "install-policy", "fixture", tenant, "0",
                          str(folder / (tenant + ".json")))
        if test_uninstall and (state/"cleanup-uninstall").exists() and not (state/"cleanup-uninstall-observed").exists():
            from psycopg import connect
            with connect(Path(database("registry","third","migration")).read_text()) as db:
                request, fence = db.execute("""SELECT i.request_id,f.nonce FROM registry_intent i
                    JOIN registry_execution_fence f USING (organization,request_id)
                    WHERE i.organization='org-household' AND i.plugin='org.fuzzypeanut.calendar'""").fetchone()
            admin("registry","third","catalog","observe-execution","org-household",request,str(fence),"compose","cleaned")
            (state/"cleanup-uninstall-observed").touch()
        if test_provider_policy:
            for action in ("approve-provider","disallow-provider"):
                if (state/action).exists():
                    (state/action).unlink()
                    admin("identity","first","operator","fixture",action,"org-work",provider)
                    (state/f"{action}-complete").touch()
            for command, operation in (("stage-provider-test","disable-provider"),
                                       ("restore-provider-test","enable-provider")):
                if (state/command).exists():
                    (state/command).unlink()
                    from psycopg import connect
                    with connect(Path(database("identity","first","migration")).read_text()) as db:
                        snapshot = (
                            db.execute("SELECT count(*) FROM platform_session WHERE provider_id='fixture-oidc'").fetchone(),
                            db.execute("SELECT count(*) FROM identity_binding WHERE provider_id='fixture-oidc'").fetchone(),
                        )
                        if operation == "disable-provider":
                            provider_test_snapshot = snapshot
                        else:
                            assert snapshot == provider_test_snapshot
                            assert db.execute("SELECT enabled FROM provider WHERE id='fixture-oidc'").fetchone() == (False,)
                            print("PASS the OIDC test created no platform session, binding or activation",flush=True)
                    admin("identity","first","operator","fixture",operation,"fixture-oidc")
                    (state/f"{command}-complete").touch()
        for command, execute in (("enable",enable),("disable",disable),("disable-optional",disable_optional),("revoke-groups",revoke_groups),("revoke-provider",revoke_provider),("activate-provider",install_provider),
                                 ("record-consumer",record_consumer),("stop-mirror",stop_mirror),("install-assistant",install_assistant),
                                 ("pause-authorization",pause_authorization),("resume-authorization",restore_authorization)):
            pending = state/command
            if pending.exists():
                pending.unlink()
                execute()
        if test_source_install:
            for command, execute in (("source-second-index", publish_second), ("source-third-index", publish_third), ("source-activate", activate_source),
                                     ("source-prepare-provider", prepare_admission), ("source-clean", clean_source),
                                     ("source-connection", connect_source)):
                if (state/command).exists():
                    (state/command).unlink()
                    execute()
                    (state/f"{command}-complete").touch()
            if (state/"source-unstaged").exists():
                (state/"source-unstaged").unlink()
                (state/"source-unstaged.tmp").write_text(json.dumps(unstaged()))
                (state/"source-unstaged.tmp").replace(state/"source-unstaged.json")
        if (state/"done").exists():
            # An older fp_auth without this file does not take the address from the Gateway.
            if not kubernetes and (folder/"client-address.pub").exists():
                verify_client_addresses(ctx)
            if test_source_install:
                from psycopg import connect
                with connect(Path(database("authorization","second","migration")).read_text()) as db:
                    snapshot = db.execute("""SELECT snapshot FROM organization_policy
                        WHERE organization_id='org-household'""").fetchone()[0]
                assert snapshot["application_actions"] == {"org.example.notes":["org.example.notes.view"]}, snapshot
                assert "org.example.notes.view" in snapshot["organization"]["allow"]
                assert [entry for entry in snapshot["entitlements"] if entry.get("groupId") == "household-members"] == [{
                    "groupId":"household-members","effect":"allow","action":"org.example.notes.view",
                    "resource":{"organizationId":"org-household","owner":"org.example.notes","type":"platform.route",
                                "id":"notes","capabilityVersion":"1.0.0"}}], snapshot["entitlements"]
                print("PASS members of the chosen group may open the installed plugin's route: action admitted, "
                      "route entitled", flush=True)
            if os.environ.get("FP_TEST_PROVIDER_MIGRATION") == "1":
                from psycopg import connect
                with connect(Path(database("identity","first","migration")).read_text()) as db:
                    actions = [row[0] for row in db.execute(
                        "SELECT action FROM identity_operator_journal WHERE user_id=%s ORDER BY created_at",
                        (ordinary["actor"],)).fetchall()]
                    assert "link" in actions and {"migrate-federated-identity","retire-migrated-binding"} <= set(actions), actions
                    assert sorted(db.execute("SELECT provider_id,enabled FROM identity_binding WHERE user_id=%s",
                        (ordinary["actor"],)).fetchall()) == sorted([("fixture-secondary",True),(local_provider,False)])
                print("PASS browser migration preserved the account's journal history and retired its previous binding",flush=True)
            if (folder/"browser-bootstrap").exists():
                from psycopg import connect
                with connect(Path(database("identity","first","migration")).read_text()) as db:
                    assert db.execute("SELECT account_id,operator_managed FROM account_administrator").fetchall() == [(UUID(actor),True)]
                    assert db.execute("SELECT count(*) FROM account_invitation WHERE bootstrap AND bound_at IS NOT NULL").fetchone() == (1,)
                    assert db.execute("""SELECT action,count(*) FROM identity_operator_journal
                        WHERE action IN ('issue-bootstrap-invitation','accept-invitation') GROUP BY action ORDER BY action""").fetchall() == [
                            ("accept-invitation",1),("issue-bootstrap-invitation",1)]
                print("PASS protected bootstrap used the shared invitation and enrolled the first canonical administrator",flush=True)
            if test_provider_activation:
                from psycopg import connect
                with connect(Path(database("identity","first","migration")).read_text()) as db:
                    assert db.execute("""SELECT action,actor,provider_id FROM identity_operator_journal
                        WHERE action IN ('stage-oidc-provider','activate-oidc-provider') ORDER BY created_at""").fetchall() == [
                        ("stage-oidc-provider",actor,"fixture-oidc"),("activate-oidc-provider",actor,"fixture-oidc")]
                print("PASS staged and activated provider each recorded one attributed administrative receipt",flush=True)
            if test_plugin_disable:
                from hashlib import sha256
                from cryptography.hazmat.primitives.serialization import load_der_private_key
                from psycopg import connect
                with connect(Path(database("registry","third","migration")).read_text()) as db:
                    disabled = db.execute("""SELECT actor,plugin,generation FROM registry_disablement_receipt
                        WHERE organization='org-household'""").fetchall()
                    assert len(disabled)==1 and disabled[0][:2]==(UUID(actor),"org.fuzzypeanut.calendar")
                    assert db.execute("""SELECT count(*) FROM registry_journal
                        WHERE operator=%s AND action='revoke-approval' AND subject='org-household'""",(actor,)).fetchone()[0]==1
                    assert db.execute("""SELECT count(*) FROM registry_eligible_activation
                        WHERE organization='org-household' AND plugin='org.fuzzypeanut.calendar'""").fetchone()[0]==0
                    assert db.execute("SELECT count(*) FROM registry_candidate WHERE plugin='org.fuzzypeanut.calendar'").fetchone()[0]==(2 if test_admission else 1)
                    if test_admission:
                        admitted = db.execute("""SELECT a.actor,c.version_precedence,c.architecture,
                            (SELECT count(*) FROM registry_approval WHERE candidate=a.candidate)
                            FROM registry_admission a JOIN registry_candidate c USING (architecture)
                            WHERE a.candidate=c.digest AND a.organization='org-household'""").fetchall()
                        assert admitted == [(UUID(actor),"1.1.0","amd64",0)]
                        assert db.execute("""SELECT count(*) FROM registry_journal
                            WHERE operator=%s AND action='admit-package'""",(actor,)).fetchone()[0]==1
                        print("PASS one organization-bound admission of verified OCI bytes without approval or publication")
                    if test_uninstall:
                        rows = db.execute("""SELECT u.browser_actor,u.completed_at IS NOT NULL,j.operator,j.action
                            FROM registry_uninstall u JOIN registry_journal j
                                ON j.subject=u.organization||'/'||u.plugin||'/'||u.request_id
                            ORDER BY j.id""").fetchall()
                        assert rows == [(UUID(actor),True,actor,"uninstall-requested"),(UUID(actor),True,actor,"uninstall-retained")]
                        print("PASS exactly one requested and completed journal event for the native uninstall")
                command = json.dumps({"organization":"org-household","actor":actor,"disable":None}).encode()
                now = int(time.time())
                claims = {"iss":"fixture-shell-session","sub":"fixture-shell-session","aud":"fp.registry",
                    "scope":"registry:catalog-admin","org":"org-household","request":"catalog-admin",
                    "fence":sha256(command).hexdigest(),"iat":now,"exp":now+4}
                raw = ".".join(encoded(json.dumps(item).encode()) for item in ({"alg":"EdDSA","kid":"default"},claims))
                signer = load_der_private_key((folder/"shell.der").read_bytes(),password=None)
                signed = raw+"."+encoded(signer.sign(raw.encode()))
                req = Request("https://localhost:8447/internal/v1/registry/catalog/administration",command,
                    {"Authorization":"Bearer "+signed,"Content-Type":"application/json"})
                try:
                    with urlopen(req,context=ctx,timeout=2):
                        raise AssertionError("Registry route key admitted to catalog administration")
                except HTTPError as failure:
                    assert failure.code==403
                print("PASS live activation withdrawal, retained artifact, exact journal receipt and separate Registry key admission")
            if test_sources:
                from psycopg import connect
                with connect(Path(database("registry","third","migration")).read_text()) as db:
                    journal = db.execute("""SELECT action,split_part(subject,' ',1) FROM registry_journal
                        WHERE operator=%s AND action ~ '^(source|publisher)-' ORDER BY id""",(actor,)).fetchall()
                    assert journal == [("source-add","household-mirror"),("publisher-trust",journal[1][1]),
                                       ("publisher-revoke",journal[2][1])], journal
                    assert db.execute("SELECT trust->'net.example.release'->>'status' FROM registry_authority").fetchone() == ("revoked",)
                    assert db.execute("SELECT count(*) FROM registry_audit_outbox WHERE delivered_at IS NULL").fetchone() == (0,)
                with connect(Path(database("audit","second","migration")).read_text()) as db:
                    delivered = db.execute("""SELECT organization,payload->>'actorId',payload->>'action' FROM audit_record
                        WHERE issuer='fixture-registry-audit' ORDER BY sequence""").fetchall()
                assert delivered == [("org-household",actor,action) for action in
                    ("fp.registry.source.add","fp.registry.publisher.trust","fp.registry.publisher.revoke")], delivered
                print("PASS each source and trust change has one actor-attributed journal row and one Registry-signed Audit record")
            if os.environ.get("FP_TEST_SLOW_PROVIDER") == "1":
                from psycopg import connect
                with connect(Path(database("identity","first","migration")).read_text()) as db:
                    linked = db.execute("""SELECT j.actor,b.enabled FROM identity_binding b
                        JOIN identity_operator_journal j ON j.user_id=b.user_id AND j.provider_id=b.provider_id
                        WHERE b.issuer=%s AND b.subject=%s AND j.action='link-federated-identity'""",(issuer,subject)).fetchall()
                    assert linked == [(actor,True)], linked
                    assert db.execute("SELECT count(*) FROM platform_session WHERE provider_id=%s",(provider,)).fetchone() == (1,)
                print("PASS the tries at a provider that was too slow changed no binding and created no session",flush=True)
            elif test_provider_policy:
                from psycopg import connect
                with connect(Path(database("identity","first","migration")).read_text()) as db:
                    server_events = db.execute("""SELECT j.actor,r.authority,j.result_revision
                        FROM server_auth_receipt r JOIN identity_operator_journal j ON j.id=r.request_id
                        ORDER BY j.result_revision""").fetchall()
                    assert server_events == [(actor,"org-household",i) for i in range(1,5)]
                    policy_events = db.execute("""SELECT j.actor,j.organization_id,r.restricted
                        FROM organization_auth_policy_receipt r JOIN identity_operator_journal j ON j.id=r.request_id
                        ORDER BY j.result_revision""").fetchall()
                    if test_provider_link:
                        binding = db.execute("""SELECT b.user_id,j.actor,j.action,b.enabled FROM identity_binding b
                            JOIN identity_operator_journal j ON j.user_id=b.user_id AND j.provider_id=b.provider_id
                            WHERE b.issuer=%s AND b.subject=%s AND j.action IN
                            ('link-federated-identity','unlink-federated-identity') ORDER BY j.action""",
                            (issuer,subject)).fetchall()
                        assert binding == [(UUID(actor),actor,"link-federated-identity",False),
                            (UUID(actor),actor,"unlink-federated-identity",False)]
                        print("PASS one real federated binding retired with one journal entry for each operation")
                assert policy_events == [(actor,"org-household",True),(actor,"org-household",False)]
                print("PASS exact organization authentication policy journal and receipt attribution")
            if os.environ.get("FP_TEST_REMOVE_PASSKEYS") == "1":
                from psycopg import connect
                with connect(Path(database("fp_auth","first","migration")).read_text()) as db:
                    events = db.execute("""SELECT a.login
                        FROM credential_event e JOIN local_account a ON a.id=e.account_id
                        WHERE e.action='passkeys_removed'""").fetchall()
                    individual = db.execute("""SELECT a.login FROM credential_event e JOIN local_account a ON a.id=e.account_id
                        WHERE e.action='passkey_removed'""").fetchall()
                    assert individual == ([(login,)] if os.environ.get("FP_TEST_INDIVIDUAL_PASSKEY") == "1" else [])
                    remaining = db.execute("SELECT count(*) FROM passkey_credential").fetchone()[0]
                    pending = db.execute("SELECT count(*) FROM passkey_challenge WHERE purpose='enroll'").fetchone()[0]
                assert events == [(login,)] and remaining == pending == 0
                print("PASS passkey removal journal and empty credential and registration state")
            if os.environ.get("FP_TEST_CHANGE_PASSWORD") == "1":
                from psycopg import connect
                with connect(Path(database("fp_auth","first","migration")).read_text()) as db:
                    changes = db.execute("""SELECT a.login FROM credential_event e
                        JOIN local_account a ON a.id=e.account_id WHERE e.action='password_changed'""").fetchall()
                assert changes == [(login,)]
                print("PASS one password change event for the verified local account")
            if test_access:
                from psycopg import connect
                with connect(Path(database("authorization","second","migration")).read_text()) as db:
                    events = db.execute("""SELECT r.command->>'kind',r.actor::text,j.actor
                        FROM access_change_receipt r JOIN policy_operator_journal j USING(organization_id,revision)
                        ORDER BY r.revision""").fetchall()
                # PRD 0004 role changes and PRD 0102 access of a member and a group, then PRD 0018 edits of the assigned
                # role: deny, remove, deny write.
                assert events == [(kind,actor,actor) for kind in ("grant","role","access","access","access","access","role",
                                                                  "rule","rule","role","access","rule","rule","rule")], events
                print("PASS one canonical actor-attributed receipt per application access change, including assigned role rule edits")
            if os.environ.get("FP_TEST_ROTATE_RECOVERY") == "1":
                from psycopg import connect
                with connect(Path(database("fp_auth","first","migration")).read_text()) as db:
                    rotations = db.execute("""SELECT a.login FROM credential_event e
                        JOIN local_account a ON a.id=e.account_id WHERE e.action='recovery_codes_rotated'""").fetchall()
                assert rotations == [(login,)]
                print("PASS one recovery rotation event for the verified local account")
            if test_protected_roles:
                from psycopg import connect
                with connect(Path(database("identity","first","migration")).read_text()) as db:
                    anchors = db.execute("SELECT account_id,operator_managed FROM account_administrator").fetchall()
                    changes = db.execute("""SELECT action,actor,user_id,request_revision,result_revision
                        FROM identity_operator_journal WHERE action IN ('grant-account-administrator','revoke-account-administrator')
                        ORDER BY result_revision""").fetchall()
                assert set(anchors) == {(UUID(actor),True),(UUID(backup),True)}
                assert changes == [("grant-account-administrator",actor,UUID(ordinary["actor"]),1,2),
                                   ("revoke-account-administrator",actor,UUID(ordinary["actor"]),2,3)]
                print("PASS the operator-appointed recovery administrator remained protected and changes were attributed")
            if test_federated:
                from psycopg import connect
                with connect(Path(database("identity","first","migration")).read_text()) as db:
                    bindings = db.execute("SELECT provider_id,enabled FROM identity_binding WHERE user_id=%s",
                                          (federated_only,)).fetchall()
                    journal = db.execute("""SELECT action,actor FROM identity_operator_journal WHERE user_id=%s
                        AND action IN ('issue-invitation','accept-invitation','issue-reset-invitation','accept-reset-invitation')
                        ORDER BY created_at""", (federated_only,)).fetchall()
                assert (provider,True) in bindings and (local_provider,True) in bindings, bindings
                assert journal == [("issue-invitation",actor),("accept-invitation",federated_only),
                                   ("issue-reset-invitation",actor),("accept-reset-invitation",federated_only)], journal
                print("PASS the federated-only account kept its enabled Dex binding through invitation enrollment and "
                      "reset, and Identity attributes both invitations to the administrator", flush=True)
            elif test_accounts and not test_protected_roles and not test_provider_policy:
                from psycopg import connect
                with connect(Path(database("identity","first","migration")).read_text()) as db:
                    changes = db.execute("""SELECT action,actor,user_id,request_revision,result_revision
                        FROM identity_operator_journal WHERE request_revision IS NOT NULL
                        ORDER BY result_revision""").fetchall()
                    created = db.execute("""SELECT j.actor,u.id,u.display_name,
                            EXISTS (SELECT 1 FROM identity_binding b WHERE b.user_id=u.id)
                        FROM account_creation_receipt r JOIN identity_operator_journal j ON j.id=r.request_id
                        JOIN canonical_user u ON u.id=j.user_id""").fetchall()
                target = UUID(ordinary["actor"])
                assert changes == [("disable-user",actor,target,1,2),("enable-user",actor,target,2,3)]
                assert len(created) == 1 and created[0][0] == actor
                test_enrollment = os.environ.get("FP_TEST_ENROLLMENT") == "1"
                assert created[0][2:] == ("New household account",test_enrollment)
                with connect(Path(database("authorization","second","migration")).read_text()) as db:
                    assert not db.execute("""SELECT EXISTS(
                        SELECT 1 FROM organization_policy WHERE snapshot->'members' ? %s)""",
                        (str(created[0][1]),)).fetchone()[0]
                print("PASS one canonical account receipt without implicit organization membership")
                if test_enrollment:
                    with connect(Path(database("identity","first","migration")).read_text()) as db:
                        changes = db.execute("""SELECT action,actor,user_id FROM identity_operator_journal
                            WHERE action IN ('issue-invitation','accept-invitation')
                            ORDER BY created_at""").fetchall()
                        assert changes == [("issue-invitation",actor,created[0][1]),
                                            ("accept-invitation",str(created[0][1]),created[0][1])]
                    with connect(Path(database("fp_auth","first","migration")).read_text()) as db:
                        assert db.execute("SELECT count(*) FROM credential_event WHERE action='initial_enrollment'").fetchone()[0] == 1
                    print("PASS exact invitation, binding and credential journal attribution")
                print("PASS one durable receipt per account transition with canonical actor attribution")
            if test_add:
                from psycopg import connect
                with connect(Path(database("authorization","second","migration")).read_text()) as db:
                    rows = db.execute("""SELECT r.member,j.actor,r.revision FROM member_addition_receipt r
                        JOIN policy_operator_journal j USING (organization_id,revision)
                        WHERE r.organization_id='org-household'""").fetchall()
                    assert len(rows) == 1 and rows[0][:2] == (UUID(ordinary["actor"]),actor)
                    policy_entry = db.execute("""SELECT snapshot->'members'->%s::text FROM organization_policy
                        WHERE organization_id='org-household'""",(ordinary["actor"],)).fetchone()[0]
                    assert policy_entry == {"scopes": {}, "groupIds": []}
                    print("PASS membership addition stored no grants or groups and one actor-attributed receipt")
                signer = load_pem_private_key((folder/"delegate.pem").read_bytes(), password=None)
                revision = rows[0][2]
                request_id = str(uuid4())
                now = int(time.time())
                claims = {"iss":"fixture-delegate","aud":"fp.authorization","sub":actor,
                    "iat":now,"nbf":now,"exp":now+5,"jti":str(uuid4()),"scope":"authorization:check",
                    "organization_id":"org-household","action":add_member,"resource_owner":"fp.authorization",
                    "resource_type":"platform.organization","resource_id":"org-household","capability_version":"1.0.0"}
                payload = {"organizationId":"org-household","memberId":str(uuid4()),
                           "requestId":request_id,"revision":revision}
                def rejected(claims):
                    fields = ({"alg":"EdDSA","typ":"JWT"},claims)
                    signed = b".".join(urlsafe_b64encode(json.dumps(field).encode()).rstrip(b"=") for field in fields)
                    proof = signed+b"."+urlsafe_b64encode(signer.sign(signed)).rstrip(b"=")
                    request = Request("https://localhost:8445/internal/v1/authorization/organization-members/addition",
                        data=json.dumps(payload).encode(), headers={"Authorization":"Bearer "+proof.decode(),
                            "Content-Type":"application/json"})
                    try:
                        with urlopen(request,context=ctx,timeout=2) as response:
                            raise AssertionError(f"invalid target binding accepted with {response.status}")
                    except HTTPError as failure:
                        assert failure.code == 409, failure.code
                rejected(claims)
                rejected({**claims,"membership":{"accountId":ordinary["actor"],"requestId":request_id,
                                                 "revision":revision,"eligible":True}})
                print("PASS direct owner rejected missing and altered membership target bindings")
            if test_members:
                from psycopg import connect
                with connect(Path(database("authorization","second","migration")).read_text()) as db:
                    rows = db.execute("""SELECT r.member,j.actor FROM member_removal_receipt r
                        JOIN policy_operator_journal j USING (organization_id,revision)
                        WHERE r.organization_id='org-household'""").fetchall()
                    assert rows == [(UUID(ordinary["actor"]),actor)]
                    assert not db.execute("""SELECT snapshot->'members' ? %s FROM organization_policy
                        WHERE organization_id='org-household'""",(ordinary["actor"],)).fetchone()[0]
                    print("PASS one durable membership removal with canonical actor attribution")
            if test_profile:
                from psycopg import connect
                with connect(Path(database("authorization","second","migration")).read_text()) as db:
                    rows = db.execute("""SELECT r.display_name,j.actor FROM organization_profile_receipt r
                        JOIN policy_operator_journal j USING (organization_id,revision)
                        WHERE r.organization_id='org-household'""").fetchall()
                    assert rows == [("Household Workspace",actor)]
                    profile = db.execute("""SELECT display_name FROM organization_policy
                        WHERE organization_id='org-household'""").fetchone()[0]
                    assert profile == "Household Workspace"
                    print("PASS one durable profile receipt with canonical actor attribution")
            if test_membership:
                from psycopg import connect
                with connect(Path(database("authorization","second","migration")).read_text()) as db:
                    rows = db.execute("""SELECT r.assigned,j.actor,r.member FROM group_membership_receipt r
                        JOIN policy_operator_journal j USING (organization_id,revision)
                        WHERE r.organization_id='org-household' ORDER BY r.revision""").fetchall()
                    assert rows == [(True,actor,UUID(ordinary["actor"])),(False,actor,UUID(ordinary["actor"]))]
                    groups = db.execute("""SELECT snapshot->'members'->%s::text->'groupIds'
                        FROM organization_policy WHERE organization_id='org-household'""",
                        (ordinary["actor"],)).fetchone()[0]
                    assert groups == []
                    print("PASS exact add and remove receipts and canonical actor attribution")
            return
        if test_access:
            for decision in ("allow","deny"):
                check = state/("application-access-"+decision)
                if check.exists():
                    check.unlink()
                    check_access(decision)
        time.sleep(.5)
    raise AssertionError("browser runner did not complete")
