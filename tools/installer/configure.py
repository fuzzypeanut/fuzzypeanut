"""Operator inputs for a complete-suite installation built from public source.

Runs as root in a disposable, network-less container with the installation's private runtime directory at /owner.
Every command is idempotent: existing keys, passwords and storage credentials are kept, so a rerun after an
interruption converges on the same state. Nothing here prints a secret.

  publisher                     local publisher key and the Registry trust file for locally signed packages
  storage                       TLS material and root credentials for the bundled object storage provider
  broker                        Authorization recipient-directory keys and Identity's trust in its projection
  policy ORG ACTOR GROUP SOURCE organization policy: the first administrator holds every platform action. The signed
                                packages in the local directory source SOURCE say who may open which application route:
                                every member of GROUP if its permission is required, only the first administrator if it
                                is optional
  administration ORG ACTOR SOURCE [APP]
                                for an organization that exists, with its {revision, policy} on standard input: names
                                the permissions the organization never admitted, as "optional APP" or as "required APP
                                PERMISSION ROUTE", or with APP writes the policy that gives APP's optional ones to the
                                first administrator and prints the revision
  installed                     whether the policy on standard input, as above, is the first one that policy wrote
  directory ORG GROUP SOURCE APP ...
                                recipient-directory and group-check admissions for these applications' routes; each
                                admits the workloads the controller enrolls for the application's plugin
  settings-gateway              administrative Gateway client identity for approved workloads
  services-gateway              application Gateway's listener, key and trust for calls between applications
  authorization-controller      Authorization's trust in the controller's key, which binds each workload it enrolls
                                to its plugin for the recipient directory
  permission-events             the Registry's key for reporting to Authorization that a plugin was uninstalled, purged,
                                upgraded or rolled back, and Authorization's trust in it; keeps a key that exists
  inputs APP SCOPE UID          the operator inputs of Mail, Files, Calendar or Contacts: Files' storage credential,
                                Contacts' OAuth clients for imports (none until contacts-migration), and on
                                Kubernetes each egress profile's destination document (the Compose controller delivers
                                those itself); the controller generates Mail's key
  mail-servers SCOPE UID         replace Mail's operator-approved private mail servers with the JSON on standard input
  files-external-storage SCOPE UID
                                replace Files' operator-approved S3-compatible external storage destinations and
                                their credentials with the JSON on standard input
  contacts-migration SCOPE UID  replace the import sources and OAuth clients an operator approved for Contacts with the JSON
                                on standard input; prints the pinned addresses the Helm chart admits
  mail-public-hosts SCOPE UID   whether Mail may use public mail hosts, from FP_MAIL_PUBLIC_HOSTS
  calendar-subscriptions SCOPE UID [add ORIGIN ADDRESS | remove ORIGIN]
                                replace the calendar servers Calendar may subscribe to with the JSON on standard input,
                                or add or remove one; prints their origins, addresses and ports
  model-servers SCOPE UID       replace the servers that the AI plugin may reach with the JSON on standard input, for every
                                plugin bound to the profile; prints their addresses and ports
  audit-writers                 Identity's, fp_auth's (when installed), the Registry's and Authorization's Audit writer keys and Audit's trust in them,
                                for installations created before those services wrote to Audit; keeps keys that exist
  provisioner                   the fp_provisioner password (operator/provisioner-password, for
                                provision-provisioner.sh) and the controller's provisioner URL; makes the
                                application input root and the workload credential root writable by the controller
                                (PRD 0031)
  approvals ORG [MAIL_NETWORK STORAGE_NETWORK CALENDAR_NETWORK EXTERNAL_NETWORK MIGRATION_NETWORK MODELS_NETWORK]
                                the operator's egress profiles (Compose: each network's ID and its destination
                                document, which the controller delivers to a plugin bound to it); on Kubernetes
                                profile names only, which the chart's fp-egress-profile-* policies enforce
"""
import base64
from hashlib import sha256
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import sys

root = Path("/owner")
operator = root / "operator"
os.umask(0o077)
KEY_ID = "org.fuzzypeanut.fixture-key"
NAMESPACE = "org.fuzzypeanut."
# Resource type each sharing provider registers with the recipient directory.
SHARED = {"contacts": "address-book", "calendar": "calendar", "mail": "mailbox", "files": "node", "documents": "document",
          "spreadsheets": "workbook", "presentations": "deck"}
# FP_TARGET=helm: platform services run in the fuzzypeanut-system namespace and workloads in fp-workloads, so
# workloads address platform services by cluster name, and certificates carry those names too.
KUBERNETES = os.environ.get("FP_TARGET") == "helm"
PLATFORM_DOMAIN = "fuzzypeanut-system.svc.cluster.local"


def platform_host(name):
    return f"{name}.{PLATFORM_DOMAIN}" if KUBERNETES else name


def package_routes(organization, source):
    """The routes of each application, by name, from the signed packages that the installer offers in SOURCE. A required
    permission is for the members. An optional one is for the administrator who installs, never for the members."""
    directory = root / "sources" / source
    applications = {}
    for plugin in json.loads((directory / "index.json").read_bytes())["plugins"]:
        digests = [version["manifest"]["digest"] for version in plugin["versions"] if not version["revoked"]]
        if not plugin["id"].startswith(NAMESPACE) or len(digests) != 1:
            raise SystemExit(f"The {source} source does not offer exactly one package of {plugin['id']}")
        data = (directory / "blobs" / "sha256" / digests[0].removeprefix("sha256:")).read_bytes()
        manifest = json.loads(data)
        if "sha256:" + sha256(data).hexdigest() != digests[0] or manifest["id"] != plugin["id"]:
            raise SystemExit(f"The signed package of {plugin['id']} does not match the {source} source")
        optional = {request["id"]: request["optional"] for request in manifest["permissions"]["requests"]}
        routes = manifest["registrations"].get("routes", [])
        for route in routes:
            if route["permission"] not in optional:
                raise SystemExit(f"{plugin['id']} has a route with the permission {route['permission']}, which it does not request")
        if not all(route["permission"].startswith(plugin["id"] + ".") for route in routes):
            raise SystemExit(f"{plugin['id']} names a permission outside its own namespace")
        applications[plugin["id"].removeprefix(NAMESPACE)] = [
            dict(action=route["permission"], optional=optional[route["permission"]], prefix=route["prefix"],
                 resource=dict(organizationId=organization, owner=plugin["id"], type="platform.route", id=route["id"],
                               capabilityVersion="1.0.0")) for route in routes]
    return applications


def openssl(*args, data=None):
    return subprocess.run(["openssl", *map(str, args)], cwd=root, input=data, check=True, capture_output=True).stdout


def secure(path, value, mode=0o640, owner=-1, group=999):
    data = value if isinstance(value, bytes) else (value if isinstance(value, str) else json.dumps(value)).encode()
    temporary = path.with_name(f".{path.name}.partial")
    temporary.write_bytes(data)
    os.chown(temporary, owner, group)
    temporary.chmod(mode)
    temporary.replace(path)


def keep(path, factory, mode=0o640):
    if not path.exists():
        secure(path, factory(), mode)
    return path.read_bytes()


def certificate(name, hosts, directory, days=90, purpose='serverAuth'):
    names = ",".join(f"DNS:{host}" for host in hosts)
    extension = root / "ca" / f"{name}.ext"
    extension.write_text(f"subjectAltName={names}\nextendedKeyUsage={purpose}\nbasicConstraints=critical,CA:FALSE\n")
    openssl("req", "-new", "-newkey", "rsa:2048", "-nodes", "-subj", f"/CN={hosts[0][:60]}",
            "-keyout", directory / "tls.key", "-out", root / "ca" / f"{name}.csr")
    openssl("x509", "-req", "-in", root / "ca" / f"{name}.csr", "-CA", "ca/cert.crt", "-CAkey", "ca/private.key",
            "-CAcreateserial", "-days", days, "-extfile", extension, "-out", directory / "tls.crt")


def settings_gateway():
    """Administrative Gateway mTLS, on initial install and when upgrading an existing suite."""
    directory = root / "admin"
    path = directory / "gateway.json"
    config = json.loads(path.read_text())
    if config.get("administrationOnly") is not True:
        raise SystemExit("Expected the administrative Gateway configuration")
    transport = {"workloadCaFile": "/run/fp/ca.crt", "workloadClientIdentityFile": "/run/fp/settings-client.pem"}
    if KUBERNETES:
        transport["workloadDomain"] = "fp-workloads.svc.cluster.local"
    if any(key in config and config[key] != value for key, value in transport.items()):
        raise SystemExit("Existing administrative workload transport differs from this installation")
    client = directory / "settings-client.pem"
    owner = path.stat().st_uid
    # Keep the renewable leaf beside the workspace client's, outside either Gateway mount.
    # Only the administrative Gateway gets this bundle.
    folder = root / "ca" / "admin-client"
    if not (folder / "tls.crt").exists():
        if client.exists():
            raise SystemExit("Missing administrative workload certificate for an existing client")
        folder.mkdir(mode=0o700, exist_ok=True)
        certificate("settings-client", ["owner-admin-probe"], folder, purpose="clientAuth")
    identity = (folder / "tls.crt").read_bytes() + (folder / "tls.key").read_bytes()
    if not client.exists() or client.read_bytes() != identity:
        secure(client, identity, owner=owner)
    updated = config | transport
    if config != updated:
        secure(path, updated, owner=owner)


def services_gateway():
    """The private listener of the application Gateway for calls between applications (PRD 0100), on initial install and
    when upgrading an existing suite. The key asks Authorization about such calls and can do nothing else."""
    path = root / "app" / "gateway.json"
    config = json.loads(path.read_text())
    owner = path.stat().st_uid
    # The certificate stays outside the mount, where it is renewed. Its name is not the one of the published origin.
    folder = root / "ca" / "gateway-services"
    if not (folder / "tls.crt").exists():
        folder.mkdir(mode=0o700, exist_ok=True)
        hosts = ["gateway-services"] + ([platform_host("gateway-services")] if KUBERNETES else [])
        certificate("gateway-services", hosts, folder)
    bundle = root / "app" / "services.pem"
    identity = (folder / "tls.crt").read_bytes() + (folder / "tls.key").read_bytes()
    if not bundle.exists() or bundle.read_bytes() != identity:
        secure(bundle, identity, owner=owner)
    if "serviceKey" in config:
        # Never restore a permission that the operator removed after the upgrade.
        return
    private = operator / "owner-services.pem"
    keep(private, lambda: openssl("genpkey", "-algorithm", "ED25519"), 0o600)
    public = openssl("pkey", "-in", private, "-pubout")
    secure(operator / "owner-services.pub", public)
    secure(root / "app" / "owner-services.key", openssl("pkey", "-in", private, "-outform", "DER"), owner=owner)
    secure(root / "authorization" / "owner-services.pub", public)
    trusted = root / "authorization" / "trust.json"
    entries = json.loads(trusted.read_text())
    entries["owner-services"] = {"keys": {"default": "/run/fp/owner-services.pub"}, "scopes": ["authorization:service-gateway"]}
    secure(trusted, entries)
    # Identity issues the delegation for the called application at the request of the same key as for a member's request.
    trusted = root / "identity" / "trust.json"
    entries = json.loads(trusted.read_text())
    scopes = entries["owner-app"]["scopes"]
    entries["owner-app"]["scopes"] = scopes + [scope for scope in ["identity:delegate-on-behalf"] if scope not in scopes]
    secure(trusted, entries)
    # Last, so that an interrupted run starts again.
    secure(path, config | {
        "serviceKey": {"issuer": "owner-services", "keyId": "default", "privateKeyFile": "/run/fp/owner-services.key"},
        "servicesIdentityFile": "/run/fp/services.pem"}, owner=owner)


def trust(service, principal, public, scope):
    secure(root / service / f"{principal}.pub", public)
    entries = json.loads((root / service / "trust.json").read_text())
    entries[principal] = {"public_key_file": f"/run/fp/{principal}.pub", "scopes": [scope]}
    secure(root / service / "trust.json", entries)


def encoded(value):
    return base64.urlsafe_b64encode(value).decode().rstrip("=")


def publisher():
    key = root / "ca" / "publisher.key"
    if not key.exists():
        openssl("genpkey", "-algorithm", "ED25519", "-out", key)
    # The Contacts packager reads the same local key under its historical file name.
    shutil.copyfile(key, root / "ca" / "calendar-publisher.key")
    public = openssl("pkey", "-in", key, "-pubout", "-outform", "DER")[-32:]
    secure(operator / "publisher-trust.json", {KEY_ID: dict(publisher="org.fuzzypeanut", namespace="org.fuzzypeanut",
                                                             status="active", public_key=encoded(public))})


def provisioner():
    """The controller provisions plugin databases as fp_provisioner, never with the administrator password."""
    password = keep(operator / "provisioner-password", lambda: secrets.token_urlsafe(32)).decode()
    # The controller reads its own CA as /run/fp/ca.crt; PostgreSQL's certificate is issued by the same CA.
    secure(root / "controller" / "provisioner-url",
           f"postgresql://fp_provisioner:{password}@{platform_host('postgres')}/fp_provisioner?sslrootcert=/run/fp/ca.crt")
    # Provisioning writes generated secrets, egress destination documents and migration credentials here, and
    # workload enrollment writes each workload's credential bundle below the credential root.
    for name in ("application-inputs", "workload-credentials"):
        parent = root / name
        parent.mkdir(exist_ok=True)
        os.chown(parent, -1, 999)
        parent.chmod(0o770)


def storage():
    directory = root / "storage"
    directory.mkdir(exist_ok=True)
    if not (directory / "tls.crt").exists():
        certificate("files-storage", list(dict.fromkeys(["storage", platform_host("storage")])), directory, days=825)
    for name, size in (("access", 20), ("secret", 32)):
        if not (directory / name).exists():
            (directory / name).write_text(secrets.token_hex(size))
    # VersityGW runs as 999:999 and is the only reader of its certificate, key and root credentials.
    for path in directory.iterdir():
        if path.is_file():
            os.chown(path, 999, 999)
            path.chmod(0o400)
    os.chown(directory, 999, 999)
    directory.chmod(0o500)


def broker():
    authorization = root / "authorization"
    key = authorization / "sharing-identity.key"
    if not key.exists():
        openssl("genpkey", "-algorithm", "ED25519", "-out", key)
        os.chown(key, -1, 999)
        key.chmod(0o640)
    public = openssl("pkey", "-in", key, "-pubout").decode()
    secure(operator / "fp.authorization.pub", public)
    secure(root / "identity" / "fp.authorization.pub", public)
    entries = json.loads((root / "identity" / "trust.json").read_text())
    entries["fp.authorization"] = {"public_key_file": "/run/fp/fp.authorization.pub",
                                   "scopes": ["identity:project-sharing-account-names"]}
    secure(root / "identity" / "trust.json", entries)
    keep(authorization / "sharing-cursor.key", lambda: secrets.token_bytes(32))
    for name in ("sharing-admission.json", "group-admission.json"):
        keep(authorization / name, lambda: b"[]")


def policy(organization, actor, group, source):
    platform = [a for a in json.loads((operator / "actions.json").read_text()) if a.startswith("platform.")]
    routes = [route for routes in package_routes(organization, source).values() for route in routes]
    applications = list(dict.fromkeys(route["action"] for route in routes))
    ceiling_path = root / "authorization" / "ceiling.json"
    ceiling = json.loads(ceiling_path.read_text())
    ceiling["allow"] = list(dict.fromkeys(ceiling["allow"] + applications))
    # Holders of platform.plugins.install may admit the plugin.* actions of a plugin installed from a source and
    # grant a group its routes (PRD 0031 increment 6); platform actions stay limited to the allow list.
    ceiling["applicationActions"] = "administrator-approved"
    secure(ceiling_path, ceiling)
    entitlements = []
    for name in platform:
        owner, kind, target = (("fp.audit", "platform.audit", "records") if name == "platform.audit.read"
                               else ("fp.authorization", "platform.organization", organization))
        entitlements.append(dict(actorId=actor, action=name, effect="allow", resource=dict(
            organizationId=organization, owner=owner, type=kind, id=target, capabilityVersion="1.0.0")))
    # Every current member of GROUP may open each application and is listed in the sharing directory, so an
    # account an administrator adds to GROUP in the Administrative Shell needs no further policy change. Separately
    # permissioned administrative routes (PRD 0047) are only for the administrator who installs.
    entitlements += [dict(dict(actorId=actor) if route["optional"] else dict(groupId=group), action=route["action"],
                          effect="allow", resource=route["resource"]) for route in routes]
    allow = platform + applications
    secure(operator / "policy.json", dict(organization={"allow": allow}, groups={group: {}},
        members={actor: {"scopes": {"allow": allow}, "groupIds": [group]}}, entitlements=entitlements,
        sharing_directory={"visibleMemberGroups": [group], "visibleGroups": {group: "Members"}}))


def administration(organization, actor, source, app=None):
    """An update leaves the policy of an organization as it is. The operator gives the first administrator what a new
    installation would have given, one application at a time. Nobody else's access changes."""
    current = json.loads(sys.stdin.read() or "null")
    if current is None:
        raise SystemExit("The organization has no policy that could be read. Nothing was changed.")
    policy = current["policy"]
    allowed = policy["organization"].setdefault("allow", [])
    offered = package_routes(organization, source)
    if app is None:
        for name, routes in offered.items():
            missing = [route for route in routes if route["action"] not in allowed]
            if any(route["optional"] for route in missing):
                print("optional", name)
            for route in missing:
                if not route["optional"]:
                    print("required", name, route["action"], route["resource"]["id"])
        return
    routes = [route for route in offered.get(app, []) if route["optional"]]
    if not routes:
        raise SystemExit(f"{app} has no separate administrative permission. Nothing was changed.")
    member = policy["members"].get(actor)
    rules = policy["entitlements"]
    if not member or "platform.plugins.install" not in member["scopes"].get("allow", []) or not any(
            rule.get("actorId") == actor and rule["action"] == "platform.plugins.install" and rule["effect"] == "allow"
            for rule in rules):
        raise SystemExit("The first administrator may no longer install applications here. Nothing was changed.")
    groups = member.get("groupIds", [])
    actions = {route["action"] for route in routes}
    denied = {action for scope in (policy["organization"], member["scopes"], *(policy["groups"][name] for name in groups))
              for action in scope.get("deny", [])}
    denied |= {rule["action"] for rule in rules if rule["effect"] == "deny"
               and (rule.get("actorId") == actor or rule.get("groupId") in groups)}
    if actions & denied:
        raise SystemExit(f"The organization's policy denies {', '.join(sorted(actions & denied))}. Nothing was changed.")
    # As when an administrator admits a plugin's actions in the Shell. The installation ceiling must cover that.
    ceiling = json.loads((root / "authorization" / "ceiling.json").read_text())
    outside = set() if ceiling.get("applicationActions") == "administrator-approved" else actions - set(ceiling["allow"])
    outside |= actions & set(ceiling.get("deny", []))
    if outside:
        raise SystemExit(f"The installation's ceiling, runtime/authorization/ceiling.json, does not allow "
                         f"{', '.join(sorted(outside))} (INSTALL.md, section 7). Nothing was changed.")
    admitted = policy.setdefault("application_actions", {}).setdefault(NAMESPACE + app, [])
    for route in routes:
        for names in (allowed, member["scopes"]["allow"], admitted):
            if route["action"] not in names:
                names.append(route["action"])
        rule = dict(actorId=actor, action=route["action"], effect="allow", resource=route["resource"])
        if rule not in rules:
            rules.append(rule)
    secure(operator / "policy.json", policy)
    print(current["revision"])


def installed():
    """Authorization stores sets in any order and writes out empty defaults. Neither is a difference."""
    def plain(value):
        if isinstance(value, dict):
            return {name: item for name, item in ((name, plain(item)) for name, item in value.items()) if item}
        return sorted((plain(item) for item in value), key=lambda item: json.dumps(item, sort_keys=True)) \
            if isinstance(value, list) else value
    current = json.loads(sys.stdin.read() or "null")
    if not current or current["revision"] != 1 or \
            plain(current["policy"]) != plain(json.loads((operator / "policy.json").read_text())):
        raise SystemExit(1)


def directory(organization, group, source, *apps):
    # Each entry names an application's route, not a workload: Authorization admits every workload the controller
    # enrolled for the plugin that owns the route (issue #125), so the entry holds across the new workload identities
    # of an upgrade, a rollback or a re-enable in the Administrative Shell. Entries an earlier installer wrote for one
    # workload principal are kept, so a workload enrolled before Authorization bound keys to plugins keeps its access.
    path = root / "authorization" / "sharing-admission.json"
    sharing = [entry for entry in json.loads(path.read_text()) if "issuer" in entry]
    checks = json.loads((root / "authorization" / "group-admission.json").read_text())
    applications = package_routes(organization, source)
    for app in apps:
        # The application's own route: the one its other routes are nested beneath.
        entry = min((route for route in applications[app] if not route["optional"]), key=lambda route: len(route["prefix"]))
        sharing.append(dict(route=entry["resource"], action=entry["action"], resourceType=SHARED[app], groupIds=[group]))
        if not any(c["organizationId"] == organization and c["action"] == entry["action"] for c in checks):
            checks.append(dict(organizationId=organization, action=entry["action"], resource=entry["resource"],
                               groupIds=[group]))
    secure(path, sharing)
    secure(root / "authorization" / "group-admission.json", checks)


def authorization_controller():
    """Authorization's trust in the controller's key for binding enrolled workloads' keys to their plugins."""
    secure(root / "authorization" / "owner-controller.pub", (operator / "owner-controller.pub").read_bytes())
    entries = json.loads((root / "authorization" / "trust.json").read_text())
    # The controller signs with key ID "default" (FP_CONTROLLER_KEY_ID), as it does for Identity and Audit.
    entries["owner-controller"] = {"keys": {"default": "/run/fp/owner-controller.pub"},
                                   "scopes": ["authorization:workload-admission"]}
    secure(root / "authorization" / "trust.json", entries)


def permission_events():
    """The Registry's own key for reporting to Authorization what happens to a plugin's permissions (PRD 0102), and
    Authorization's trust in it. Installations created before that gain both; a key that exists stays."""
    name = "owner-registry-authorization"
    private, public = operator / f"{name}.pem", operator / f"{name}.pub"
    if not private.exists():
        secure(private, openssl("genpkey", "-algorithm", "ED25519"), 0o600, -1, 0)
    if not public.exists():
        secure(public, openssl("pkey", "-in", private, "-pubout"))
    secure(root / "registry" / "authorization.key", private.read_bytes())
    secure(root / "authorization" / f"{name}.pub", public.read_bytes())
    entries = json.loads((root / "authorization" / "trust.json").read_text())
    entries[name] = {"keys": {"default": f"/run/fp/{name}.pub"}, "scopes": ["authorization:permission-lifecycle"]}
    secure(root / "authorization" / "trust.json", entries)


def inputs(app, scope, uid):
    if app not in ("files", "mail", "calendar", "contacts"):
        raise SystemExit(f"{app} takes no operator inputs")
    if not KUBERNETES and app not in ("files", "contacts"):
        return
    uid = int(uid)
    parent = root / "application-inputs"
    # The controller (group 999) inspects metadata in the input root and provisions inputs there (PRD 0031);
    # nothing else can.
    os.chown(parent, uid, 999)
    parent.chmod(0o770)
    target = parent / scope
    target.mkdir(exist_ok=True)
    # With Compose the controller writes the generated secrets and egress documents of this scope too. On Kubernetes
    # the directory becomes the operator's application Secret, and the controller keeps generated secrets apart.
    os.chown(target, uid if KUBERNETES else 999, 999)
    target.chmod(0o750)
    if app == "contacts":
        # Sources approved with contacts-migration survive a rerun; none by default.
        documents = {"secret.contacts-migration-oauth": {}}
        if KUBERNETES:
            documents["egress.contacts-migration.json"] = {"destinations": []}
        for name, value in documents.items():
            if not (target / name).exists():
                secure(target / name, json.dumps(value), 0o440, uid)
        return
    if app == "files":
        credential = dict(accessKeyId=(root / "storage" / "access").read_text().strip(),
                          secretAccessKey=(root / "storage" / "secret").read_text().strip())
        secure(target / "secret.files-storage-credential", json.dumps(credential), 0o440, uid)
        # External storage the operator approved with files-external-storage survives a rerun; none by default.
        external = target / "secret.files-external-storage-credential"
        if not external.exists():
            secure(external, "{}", 0o440, uid)
        if KUBERNETES and not (target / "egress.files-external-storage.json").exists():
            secure(target / "egress.files-external-storage.json", json.dumps({"destinations": []}), 0o440, uid)
    if not KUBERNETES:
        return
    # Private mail servers an operator approved with mail-servers, and calendar servers approved with outside-access,
    # survive a rerun.
    if app == "calendar" and (target / "egress.calendar-subscriptions.json").exists():
        return
    existing = target / "egress.mail-destinations.json"
    providers = json.loads(existing.read_text())["providers"] if existing.exists() else []
    profile, document = {
        "mail": ("mail-destinations", dict(allowPublicHosts=os.environ.get("FP_MAIL_PUBLIC_HOSTS") == "1",
                                           providers=providers)),
        "files": ("files-object-storage", dict(endpoint=dict(host=platform_host("storage"), port=7070),
                                               ca=(root / "development-ca.crt").read_text(), bucket="fuzzypeanut-files",
                                               prefix="files", memberQuotaBytes=10 * 1024 ** 3)),
        # Calendar subscribes only to destinations the operator lists with outside-access; none by default.
        "calendar": ("calendar-subscriptions", {"destinations": []}),
    }[app]
    secure(target / f"egress.{profile}.json", json.dumps(document), 0o440, uid)


def mail_servers(scope, uid):
    """Validate the operator's list and write it as Mail's private providers; public-host policy is unchanged."""
    import re
    host = re.compile(r"^(?=.{1,253}$)[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$")
    try:
        servers = json.load(sys.stdin)["servers"]
    except (ValueError, KeyError, TypeError):
        raise SystemExit('Expected JSON of the form {"servers": [...]}; see INSTALL.md.')

    def endpoint(server, name):
        value = server.get(name)
        if not (isinstance(value, dict) and set(value) == {"host", "port", "security"} and isinstance(value["host"], str)
                and host.match(value["host"]) and isinstance(value["port"], int) and 0 < value["port"] < 65536
                and value["security"] in ("tls", "starttls")):
            raise SystemExit(f"{server.get('id', '?')}: {name} needs host, port and security (tls or starttls).")
        return value

    def network(server):
        """On Helm, the address block the chart lets Mail reach (suite.sh reads it); Mail never sees it."""
        import ipaddress
        value = server.get("network")
        if value is None:
            if KUBERNETES:
                raise SystemExit(f"{server.get('id', '?')}: on Helm each server needs network, the address block "
                                 "of the server, such as 192.168.1.20/32.")
            return
        try:
            block = ipaddress.ip_network(value, strict=True) if isinstance(value, str) and "/" in value else None
        except ValueError:
            block = None
        if block is None or block.prefixlen < (24 if block.version == 4 else 64):
            raise SystemExit(f"{server.get('id', '?')}: network must be an address block such as 192.168.1.20/32, "
                             "no wider than /24 (IPv6 /64).")
        # suite.sh keeps this text for the chart, and Kubernetes takes only the canonical form. Python also reads a
        # dotted mask (/255.255.255.0), a padded prefix (/024) and an IPv6 scope (%eth0).
        if value != str(block) or "%" in value:
            raise SystemExit(f"{server.get('id', '?')}: write network as {re.sub('%[^/]*', '', str(block))}.")

    providers, seen = [], set()
    for server in servers if isinstance(servers, list) else [None]:
        if not isinstance(server, dict) or not set(server) <= {"id", "name", "imap", "smtp", "ca", "domains", "network"}:
            raise SystemExit("Each server takes only id, name, imap, smtp, ca, domains and network.")
        network(server)
        ident, name = server.get("id"), server.get("name")
        if not (isinstance(ident, str) and re.fullmatch(r"[A-Za-z0-9-]{1,40}", ident)) or ident in seen or ident == "custom":
            raise SystemExit("Each server needs a unique id of up to 40 letters, digits and hyphens (not custom).")
        if not (isinstance(name, str) and 0 < len(name.strip()) <= 80):
            raise SystemExit(f"{ident}: name must be 1 to 80 characters.")
        provider = dict(id=ident, name=name.strip(), imap=endpoint(server, "imap"), smtp=endpoint(server, "smtp"),
                        allowPrivate=True)
        if "ca" in server:
            ca = server["ca"]
            if not (isinstance(ca, str) and "-----BEGIN CERTIFICATE-----" in ca and subprocess.run(
                    ["openssl", "x509", "-noout"], input=ca.encode(), capture_output=True).returncode == 0):
                raise SystemExit(f"{ident}: ca must be the PEM text of the server's certificate authority.")
            provider["ca"] = ca
        domains = server.get("domains", [])
        if not (isinstance(domains, list) and len(domains) <= 1 and all(isinstance(d, str) and host.match(d) for d in domains)):
            raise SystemExit(f"{ident}: domains takes at most one domain name.")
        provider["domains"] = domains
        seen.add(ident)
        providers.append(provider)
    target = root / "application-inputs" / scope / "egress.mail-destinations.json"
    if not target.exists():
        raise SystemExit("Mail has no approved inputs yet; finish install first.")
    destinations = json.loads(target.read_text())
    destinations["providers"] = providers
    secure(target, json.dumps(destinations), 0o440, int(uid))
    # The operator's profile document, which the controller delivers whenever it provisions Mail again.
    profile = root / "controller" / "egress" / "mail-destinations.json"
    if profile.exists():
        document = json.loads(profile.read_text())
        document["providers"] = providers
        secure(profile, json.dumps(document))
    print(f"Approved {len(providers)} private mail server(s).")


def files_external_storage(scope, uid):
    """Validate the operator's S3-compatible destinations and write them as Files' external storage: the destination
    document of the files-external-storage egress profile and, apart from it, the credential secret."""
    import re
    host = re.compile(r"^(?=.{1,253}$)[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$")
    segment = re.compile(r"^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$")
    try:
        entries = json.load(sys.stdin)["destinations"]
    except (ValueError, KeyError, TypeError):
        raise SystemExit('Expected JSON of the form {"destinations": [...]}; see INSTALL.md.')
    if not isinstance(entries, list) or len(entries) > 16:
        raise SystemExit("destinations must be a list of at most 16 destinations.")
    destinations, credentials = [], {}
    for entry in entries:
        allowed = {"id", "name", "endpoint", "bucket", "region", "prefix", "ca", "accessKeyId", "secretAccessKey"}
        if not isinstance(entry, dict) or not set(entry) <= allowed:
            raise SystemExit("Each destination takes only " + ", ".join(sorted(allowed)) + ".")
        ident, name = entry.get("id"), entry.get("name")
        if not (isinstance(ident, str) and re.fullmatch(r"[a-z0-9][a-z0-9-]{0,39}", ident)) or ident in credentials:
            raise SystemExit("Each destination needs a unique id of up to 40 lower-case letters, digits and hyphens.")
        if not (isinstance(name, str) and 0 < len(name.strip()) <= 80 and name.isprintable()):
            raise SystemExit(f"{ident}: name must be 1 to 80 characters.")
        endpoint = entry.get("endpoint")
        if not (isinstance(endpoint, dict) and set(endpoint) == {"host", "port"} and isinstance(endpoint["host"], str)
                and host.match(endpoint["host"]) and isinstance(endpoint["port"], int) and 0 < endpoint["port"] < 65536):
            raise SystemExit(f"{ident}: endpoint needs a host name (not a URL) and a port; Files always uses HTTPS.")
        bucket, prefix = entry.get("bucket"), entry.get("prefix", "")
        if not (isinstance(bucket, str) and segment.match(bucket)):
            raise SystemExit(f"{ident}: bucket must be a bucket name.")
        if not (isinstance(prefix, str) and all(segment.match(part) for part in prefix.split("/") if part)):
            raise SystemExit(f"{ident}: prefix must be a path of letters, digits, dots, hyphens and underscores.")
        region = entry.get("region", "us-east-1")
        if not (isinstance(region, str) and re.fullmatch(r"[A-Za-z0-9-]{1,64}", region)):
            raise SystemExit(f"{ident}: invalid region.")
        key, secret = entry.get("accessKeyId"), entry.get("secretAccessKey")
        if not (isinstance(key, str) and key and isinstance(secret, str) and secret):
            raise SystemExit(f"{ident}: accessKeyId and secretAccessKey are required.")
        destination = dict(id=ident, name=name.strip(), endpoint=endpoint, bucket=bucket, region=region, prefix=prefix)
        if "ca" in entry:
            ca = entry["ca"]
            if not (isinstance(ca, str) and "-----BEGIN CERTIFICATE-----" in ca and subprocess.run(
                    ["openssl", "x509", "-noout"], input=ca.encode(), capture_output=True).returncode == 0):
                raise SystemExit(f"{ident}: ca must be the PEM text of the endpoint's certificate authority.")
            destination["ca"] = ca
        destinations.append(destination)
        credentials[ident] = dict(accessKeyId=key, secretAccessKey=secret)
    target = root / "application-inputs" / scope
    if not (target / "secret.files-storage-credential").exists():
        raise SystemExit("Files has no approved inputs yet; finish install first.")
    document = json.dumps(dict(destinations=destinations))
    secure(target / "secret.files-external-storage-credential", json.dumps(credentials), 0o440, int(uid))
    # On Compose the controller copied the profile document here when it provisioned Files; replace that copy too.
    secure(target / "egress.files-external-storage.json", document, 0o440, int(uid))
    # The operator's profile document, which the controller delivers whenever it provisions Files again.
    profile = root / "controller" / "egress" / "files-external-storage.json"
    if profile.exists():
        secure(profile, document)
    print(f"Approved {len(destinations)} external storage destination(s).")


def https_origin(value):
    """The host and port of an HTTPS origin with a host name. A last label that is a number makes it an address."""
    import re
    label = r"[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?"
    form = re.compile(rf"https://(?=[^/:]{{1,253}}(?:[/:]|$))(?P<host>{label}(?:\.{label})*)(?::(?P<port>[0-9]{{1,5}}))?/?")
    match = form.fullmatch(value) if isinstance(value, str) else None
    host, port = (match["host"].lower(), int(match["port"] or 443)) if match else ("", 0)
    try:
        if any(part.startswith("xn--") for part in host.split(".")):
            host.encode().decode("idna")
    except UnicodeError:
        match = None
    if not match or not 0 < port < 65536 or re.fullmatch(r"[0-9]+|0x[0-9a-f]*", host.rsplit(".", 1)[-1]):
        raise SystemExit("Each origin must be https:// with a host name, not an address, and an optional port.")
    return host, port


def certificate_authority(origin, ca):
    if not (isinstance(ca, str) and "-----BEGIN CERTIFICATE-----" in ca and subprocess.run(
            ["openssl", "x509", "-noout"], input=ca.encode(), capture_output=True).returncode == 0):
        raise SystemExit(f"{origin}: ca must be the PEM text of the origin's certificate authority.")
    return ca


def mail_public_hosts(scope, uid):
    """Whether Mail may use public mail hosts (FP_MAIL_PUBLIC_HOSTS); its private providers are unchanged."""
    delivered = root / "application-inputs" / scope / "egress.mail-destinations.json"
    if not delivered.exists():
        raise SystemExit("Mail has no approved inputs yet; finish install first.")
    document = json.loads(delivered.read_text())
    document["allowPublicHosts"] = os.environ.get("FP_MAIL_PUBLIC_HOSTS") == "1"
    secure(delivered, json.dumps(document), 0o440, int(uid))
    profile = root / "controller" / "egress" / "mail-destinations.json"
    if profile.exists():
        secure(profile, json.dumps(document))


def calendar_subscriptions(scope, uid, change=None, server=None, address=None):
    """Validate the operator's calendar servers and write them as the only ones Calendar may subscribe to. With "add"
    or "remove", change that one server of the present list; adding one again renews its address and keeps its ca.
    Prints what suite.sh keeps for the chart. Calendar connects to the address given here and follows no redirect, and refuses to
    start with an entry that it cannot read, so the rules are at least as strict as its own."""
    import ipaddress
    usage = 'Expected JSON of the form {"destinations": [{"origin": "https://...", "address": "..."}]}; see INSTALL.md.'
    delivered = root / "application-inputs" / scope / "egress.calendar-subscriptions.json"
    if not delivered.exists():
        raise SystemExit("Calendar has no approved inputs yet; finish install first.")
    if change:
        host, port = https_origin(server)
        given = json.loads(delivered.read_text())
        kept = [entry for entry in given["destinations"] if https_origin(entry["origin"]) != (host, port)]
        earlier = [entry for entry in given["destinations"] if entry not in kept]
        if change == "remove" and not earlier:
            raise SystemExit(f"{server} is not in the list. Nothing was changed.")
        given["destinations"] = kept + ([{**(earlier or [{}])[0], "origin": server, "address": address}] if change == "add" else [])
    else:
        try:
            given = json.load(sys.stdin)
        except ValueError:
            raise SystemExit(usage) from None
    entries = given.get("destinations") if isinstance(given, dict) and set(given) == {"destinations"} else None
    if not isinstance(entries, list):
        raise SystemExit(usage)
    if len(entries) > 32:
        raise SystemExit("destinations must be a list of at most 32 origins.")
    # Addresses that a NAT64 gateway translates can stand for internal ones.
    internal = [ipaddress.ip_network(block) for block in ("64:ff9b::/96", os.environ.get("FP_POD_CIDR") or "10.42.0.0/16")]
    destinations, approved = {}, []
    for entry in entries:
        if not isinstance(entry, dict) or not {"origin", "address"} <= set(entry) <= {"origin", "address", "ca"}:
            raise SystemExit("Each destination needs origin and address, and takes ca.")
        host, port = https_origin(entry["origin"])
        origin = f"https://{host}" + ("" if port == 443 else f":{port}")
        if origin in destinations:
            raise SystemExit(f"{origin} is listed twice.")
        value = entry["address"]
        try:
            address = ipaddress.ip_address(value) if isinstance(value, str) and "%" not in value else None
        except ValueError:
            address = None
        address = getattr(address, "ipv4_mapped", None) or address
        if address is None or not address.is_global or address.is_multicast or getattr(address, "sixtofour", None) \
                or any(address in block for block in internal if block.version == address.version):
            raise SystemExit(f"{origin}: address must be one public IPv4 or IPv6 address. Calendar never connects to internal ones.")
        destinations[origin] = {"origin": origin, "address": str(address)}
        if "ca" in entry:
            destinations[origin]["ca"] = certificate_authority(origin, entry["ca"])
        approved.append(dict(origin=origin, cidr=f"{address}/{address.max_prefixlen}", ports=[port]))
    document = json.dumps(dict(destinations=list(destinations.values())))
    # The controller delivers at most this much.
    if len(document) > 256 * 1024:
        raise SystemExit("The destinations with their certificates are larger than 256 KiB.")
    secure(delivered, document, 0o440, int(uid))
    # The operator's profile document, which the controller delivers whenever it provisions Calendar again.
    profile = root / "controller" / "egress" / "calendar-subscriptions.json"
    if profile.exists():
        secure(profile, document)
    print(json.dumps(approved, separators=(",", ":")))


def contacts_migration(scope, uid):
    """Validate the operator's import sources and write them as Contacts' inputs: the destination document of the
    contacts-migration egress profile and, apart from it, the OAuth clients. The rules are at least as strict as
    Contacts' own, which turns every import off for one invalid entry. No message repeats a value of the clients."""
    import ipaddress
    import re
    google = ("https://oauth2.googleapis.com", "https://people.googleapis.com")
    microsoft = ("https://login.microsoftonline.com", "https://graph.microsoft.com")

    def fields(value, allowed, what):
        if not isinstance(value, dict) or not set(value) <= set(allowed):
            raise SystemExit(f"{what} takes only {', '.join(allowed)}.")
        return value

    def text(value):
        return isinstance(value, str) and 0 < len(value.strip()) and len(value) <= 2048 and value.isprintable()

    try:
        given = json.load(sys.stdin)
    except ValueError:
        raise SystemExit('Expected JSON of the form {"destinations": [...]}; see INSTALL.md.') from None
    fields(given, ("destinations", "redirectUri", "google", "microsoft"), "The file")
    entries = given.get("destinations")
    if not isinstance(entries, list) or len(entries) > 32:
        raise SystemExit("destinations must be a list of at most 32 origins.")
    destinations, pinned = {}, []
    for entry in entries:
        fields(entry, ("origin", "carddav", "address", "ca"), "Each destination")
        host, port = https_origin(entry.get("origin"))
        origin = f"https://{host}" + ("" if port == 443 else f":{port}")
        if origin in destinations:
            raise SystemExit(f"{origin} is listed twice.")
        document = {"origin": origin}
        if not isinstance(entry.get("carddav", False), bool):
            raise SystemExit(f"{origin}: carddav must be true or false.")
        if entry.get("carddav"):
            if origin in google + microsoft:
                raise SystemExit(f"{origin}: carddav is not for Google's and Microsoft's own origins.")
            document["carddav"] = True
        if "address" in entry:
            value = entry["address"]
            try:
                address = ipaddress.ip_address(value) if isinstance(value, str) and "%" not in value else None
            except ValueError:
                address = None
            address = getattr(address, "ipv4_mapped", None) or address
            if address is None or address.is_unspecified or address.is_loopback or address.is_link_local \
                    or address.is_multicast or str(address) == "255.255.255.255":
                raise SystemExit(f"{origin}: address must be one IPv4 or IPv6 address, not loopback, link-local or multicast.")
            document["address"] = str(address)
            pinned.append(dict(cidr=f"{address}/{address.max_prefixlen}", ports=[port]))
        elif KUBERNETES and port != 443:
            raise SystemExit(f"{origin}: on Helm an origin on another port than 443 needs address.")
        if "ca" in entry:
            document["ca"] = certificate_authority(origin, entry["ca"])
        destinations[origin] = document

    clients = {}
    for name, keys, origins in (("google", ("clientId", "clientSecret"), google),
                                ("microsoft", ("clientId", "clientSecret", "tenant"), microsoft)):
        if name not in given:
            continue
        client = fields(given[name], keys, name)
        if set(client) != set(keys) or not all(text(value) for value in client.values()):
            raise SystemExit(f"{name} needs {', '.join(keys)}, each non-empty text.")
        if not re.fullmatch(r"[A-Za-z0-9-][A-Za-z0-9.-]*", client.get("tenant", "none")):
            raise SystemExit(f"{name}: tenant must be the tenant's ID or domain name.")
        for origin in origins:
            if origin not in destinations:
                raise SystemExit(f"{name} needs {origin} in destinations.")
        clients[name] = client
    if clients or "redirectUri" in given:
        port = os.environ["FP_APP_PORT"]
        expected = (f"https://{os.environ['FP_APP_HOST']}" + ("" if port == "443" else f":{port}")
                    + f"/apps/{os.environ['FP_ORGANIZATION']}/org.fuzzypeanut.contacts")
        if given.get("redirectUri") != expected:
            raise SystemExit(f"redirectUri must be {expected}, as registered with the provider.")
        # Contacts reads this address with the same rules as an origin.
        https_origin(f"https://{os.environ['FP_APP_HOST']}")
        clients["redirectUri"] = expected

    target = root / "application-inputs" / scope
    secret, delivered = target / "secret.contacts-migration-oauth", target / "egress.contacts-migration.json"
    if not secret.exists() or not delivered.exists():
        raise SystemExit("Contacts has no approved import inputs yet. Nothing was changed.")
    document = json.dumps(dict(destinations=list(destinations.values())))
    # The controller delivers at most this much.
    if len(document) > 256 * 1024:
        raise SystemExit("The destinations with their certificates are larger than 256 KiB.")
    # On Compose the controller copied the profile document here when it provisioned Contacts; replace that copy too.
    secure(delivered, document, 0o440, int(uid))
    secure(secret, json.dumps(clients), 0o440, int(uid))
    # The operator's profile document, which the controller delivers whenever it provisions Contacts again.
    profile = root / "controller" / "egress" / "contacts-migration.json"
    if profile.exists():
        secure(profile, document)
    print(f"Approved {len(destinations)} import source origin(s); sign-in clients: "
          f"{', '.join(sorted(set(clients) - {'redirectUri'})) or 'none'}.", file=sys.stderr)
    print(json.dumps(pinned))


def audit_writers():
    entries = json.loads((root / "audit" / "trust.json").read_text())
    for name, services in (("owner-identity", ("identity",)), ("owner-auth", ("fp-auth", "admin-auth")),
                           ("owner-registry-audit", ("registry",)), ("owner-authorization-audit", ("authorization",))):
        private = operator / f"{name}.pem"
        if not private.exists():
            secure(private, openssl("genpkey", "-algorithm", "ED25519"), 0o600, -1, 0)
        public = operator / f"{name}.pub"
        if not public.exists():
            secure(public, openssl("pkey", "-in", private, "-pubout"))
        for service in services:
            # FP_IDENTITY=oidc (PRD 0041) has no fp_auth directories.
            if (root / service).is_dir() and not (root / service / "audit.key").exists():
                secure(root / service / "audit.key", private.read_bytes())
        secure(root / "audit" / f"{name}.pub", public.read_bytes())
        entries[name] = {"keys": {"default": f"/run/fp/{name}.pub"}, "scopes": ["audit:write"]}
    # The Gateway before each fp_auth states the client's address, which fp_auth's limit of failed sign-ins needs.
    for service, gateway in (("fp-auth", "owner-app"), ("admin-auth", "owner-admin")):
        if (root / service).is_dir() and not (root / service / "gateway.pub").exists():
            secure(root / service / "gateway.pub", (operator / f"{gateway}.pub").read_bytes())
    # Upgrade the previous Gateway configuration exactly once. Never
    # restore a history permission removed after the upgrade.
    app_path = root / "app" / "gateway.json"
    app = json.loads(app_path.read_text())
    if "audit" not in app:
        admin = json.loads((root / "admin" / "gateway.json").read_text())
        if "owner-admin" in entries:
            scopes = entries["owner-admin"]["scopes"]
            entries["owner-admin"]["scopes"] = sorted(set(scopes) | {"audit:diagnosis","audit:own-diagnoses"})
        secure(root / "audit" / "owner-app.pub", (operator / "owner-app.pub").read_bytes())
        entries.setdefault("owner-app", {"keys":{"default":"/run/fp/owner-app.pub"}, "scopes":["audit:own-diagnoses"]})
        app["audit"] = dict(admin["audit"], key=app["sessionKey"])
        secure(root / "audit" / "trust.json", entries)
        secure(app_path, app, owner=app_path.stat().st_uid)
        return
    secure(root / "audit" / "trust.json", entries)


def application_scope(organization, plugin):
    """The name that the controller gives the inputs of a plugin (application-scope)."""
    return "fp-application-" + sha256("\0".join(("fp.application.v1", organization, plugin)).encode()).hexdigest()[:48]


def model_servers_document(scope):
    """Where a plugin finds its list of model servers. Makes the directory as inputs does."""
    target, uid = root / "application-inputs" / scope, root.stat().st_uid
    target.parent.mkdir(exist_ok=True)
    os.chown(target.parent, uid, 999)
    target.parent.chmod(0o770)
    target.mkdir(exist_ok=True)
    os.chown(target, uid if KUBERNETES else 999, 999)
    target.chmod(0o750)
    return target / "egress.model-servers.json"


def certificates(host, text):
    """Every certificate in TEXT, each read and written again. The plugin refuses the whole list for one it cannot read,
    and nothing else that somebody pasted, such as a private key, may go on to it."""
    import re
    blocks = re.findall(r"-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----", text) if isinstance(text, str) else []
    if not blocks or len(blocks) != text.count("-----BEGIN ") or len(blocks) != text.count("-----END "):
        raise SystemExit(f"{host}: ca must be the PEM text of certificates only, each one complete.")
    written = []
    for block in blocks:
        done = subprocess.run(["openssl", "x509"], input=block.encode(), capture_output=True)
        if done.returncode:
            raise SystemExit(f"{host}: a certificate in ca cannot be read.")
        written.append(done.stdout.decode())
    return "".join(written)


def model_servers(scope, uid):
    """Validate the operator's list of model servers (PRD 0103) and write it. The plugin refuses to start with an entry
    that it cannot read, so the rules are at least as strict as its own. Prints what suite.sh keeps for the chart."""
    import ipaddress
    import re

    def fields(value, needed, optional, what):
        if not isinstance(value, dict) or not needed <= set(value) <= needed | optional:
            raise SystemExit(f"{what} needs {', '.join(sorted(needed)) or 'nothing'}" + (f" and takes {', '.join(sorted(optional))}." if optional else "."))
        return value

    label = r"[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?"

    def host_name(value):
        host = value.lower() if isinstance(value, str) and value.isascii() else ""
        if len(host) > 253 or not re.fullmatch(rf"{label}(\.{label})*", host) or host.rsplit(".", 1)[-1][0].isdigit():
            raise SystemExit(f"{value}: a host must be a name, not an address or a URL.")
        return host

    def block(value, host):
        try:
            net = ipaddress.ip_network(value) if isinstance(value, str) and "%" not in value else None
        except ValueError:
            net = None
        # Other notations of an IPv4 address, and address blocks with a mask instead of a length.
        if net is None or "/" in value and not value.rsplit("/", 1)[1].isdigit() or net.version == 6 and any(
                net.overlaps(ipaddress.ip_network(other)) for other in ("::ffff:0:0/96", "64:ff9b::/96")):
            raise SystemExit(f"{host}: addresses must be IPv4 or IPv6 addresses, or blocks such as 10.1.2.0/24.")
        return net

    try:
        given = json.load(sys.stdin)
    except ValueError:
        raise SystemExit('Expected JSON of the form {"servers": [...]}; see INSTALL.md.') from None
    fields(given, set(), {"allowPublicHosts", "installation", "servers"}, "The file")
    public, servers = given.get("allowPublicHosts", False), given.get("servers", [])
    if type(public) is not bool:
        raise SystemExit("allowPublicHosts must be true or false.")
    if not isinstance(servers, list) or len(servers) > 32:
        raise SystemExit("servers must be a list of at most 32 servers.")
    document = {"allowPublicHosts": public, "servers": []}
    if "installation" in given:
        own = fields(given["installation"], {"hosts", "addresses"}, set(), "installation")
        if not all(isinstance(own[name], list) for name in own):
            raise SystemExit("installation needs lists of hosts and addresses.")
        document["installation"] = {"hosts": [host_name(host) for host in own["hosts"]],
                                    "addresses": [str(block(value, "installation")) for value in own["addresses"]]}
    if public and not all(document.get("installation", {}).get(name) for name in ("hosts", "addresses")):
        raise SystemExit("allowPublicHosts needs installation, with the host names and public addresses of this installation.")
    never = [ipaddress.ip_network(value) for value in (
        "0.0.0.0/8", "127.0.0.0/8", "169.254.0.0/16", "224.0.0.0/3", "100.100.100.200", "::", "::1", "fe80::/10", "ff00::/8",
        "fd00:ec2::254", "fd20:ce::254")]
    pods = ipaddress.ip_network(os.environ.get("FP_POD_CIDR") or "10.42.0.0/16", strict=False) if KUBERNETES else ipaddress.ip_network("::/128")
    seen, approved = set(), []
    for entry in servers:
        fields(entry, {"name", "host", "port", "addresses", "inside"}, {"tls", "ca"}, "Each server")
        host, port, name, tls = host_name(entry["host"]), entry["port"], entry["name"], entry.get("tls", True)
        if type(port) is not int or not 0 < port < 65536:
            raise SystemExit(f"{host}: port must be a number from 1 to 65535.")
        if not isinstance(name, str) or not 0 < len(name) <= 100 or not name.isprintable():
            raise SystemExit(f"{host}: name must have 1 to 100 characters.")
        if type(entry["inside"]) is not bool or type(tls) is not bool:
            raise SystemExit(f"{host}: inside and tls must be true or false.")
        if not tls and (not entry["inside"] or "ca" in entry):
            raise SystemExit(f"{host}: only a server inside can do without TLS, and it takes no ca.")
        if (host, port) in seen:
            raise SystemExit(f"{host}:{port} is listed twice.")
        seen.add((host, port))
        if not isinstance(entry["addresses"], list) or not 0 < len(entry["addresses"]) <= 32:
            raise SystemExit(f"{host}: addresses must be a list of 1 to 32 addresses.")
        blocks = [block(value, host) for value in entry["addresses"]]
        if any(net.version == other.version and net.overlaps(other) for net in blocks for other in never):
            raise SystemExit(f"{host}: this address is never a model server.")
        server = {"name": name, "host": host, "port": port, "addresses": [str(net) for net in blocks],
                  "inside": entry["inside"], "tls": tls}
        if "ca" in entry:
            server["ca"] = certificates(host, entry["ca"])
        if any(net.version == pods.version and net.overlaps(pods) and net.prefixlen < net.max_prefixlen for net in blocks):
            print(f"Warning: the addresses of {host} include this installation's own Pods.", file=sys.stderr)
        document["servers"].append(server)
        approved.append({"host": host, "port": port, "cidrs": server["addresses"]})
    data = json.dumps(document)
    if len(data) > 250_000:  # The controller delivers at most 256 KiB.
        raise SystemExit("The list is too long.")
    # Every plugin that declares the profile by this name has a copy. On Kubernetes the installer writes it, also before the installation.
    copies = set((root / "application-inputs").glob("*/egress.model-servers.json"))
    if KUBERNETES:
        copies.add(model_servers_document(scope))
    for copy in sorted(copies):
        secure(copy, data, 0o440, int(uid))
    profile = root / "controller" / "egress" / "model-servers.json"
    if profile.exists():
        secure(profile, data)
    print(json.dumps({"public": public, "servers": approved}))


def destinations():
    """The operator's destination document of each egress profile, which the controller delivers on Compose as
    egress.<profile>.json to every plugin bound to the profile. Operator changes, such as mail-servers, are kept."""
    directory = root / "controller" / "egress"
    directory.mkdir(exist_ok=True)
    os.chown(directory, -1, 999)
    directory.chmod(0o750)
    mail = directory / "mail-destinations.json"
    providers = json.loads(mail.read_text())["providers"] if mail.exists() else []
    external = directory / "files-external-storage.json"
    migration = directory / "contacts-migration.json"
    calendar = directory / "calendar-subscriptions.json"
    models = directory / "model-servers.json"
    documents = {
        # Contacts' direct imports: none until the operator approves sources with contacts-migration.
        "contacts-migration": json.loads(migration.read_text()) if migration.exists() else {"destinations": []},
        # Files' external storage: none until the operator approves destinations with files-external-storage.
        "files-external-storage": json.loads(external.read_text()) if external.exists() else {"destinations": []},
        "mail-destinations": dict(allowPublicHosts=os.environ.get("FP_MAIL_PUBLIC_HOSTS") == "1", providers=providers),
        "files-object-storage": dict(endpoint=dict(host=platform_host("storage"), port=7070),
                                     ca=(root / "development-ca.crt").read_text(), bucket="fuzzypeanut-files",
                                     prefix="files", memberQuotaBytes=10 * 1024 ** 3),
        # Calendar's subscriptions: none until the operator lists calendar servers with outside-access.
        "calendar-subscriptions": json.loads(calendar.read_text()) if calendar.exists() else {"destinations": []},
        # The AI plugin's servers: none until the operator lists them with outside-access.
        "model-servers": json.loads(models.read_text()) if models.exists() else {},
    }
    for profile, document in documents.items():
        secure(directory / f"{profile}.json", json.dumps(document))


def approvals(organization, mail_network="", storage_network="", calendar_network="", external_network="",
              migration_network="", models_network=""):
    # On Kubernetes a profile names no network: the operator's fp-egress-profile-* policies grant its destinations.
    networks = dict(zip(("mail-destinations", "files-object-storage", "calendar-subscriptions", "files-external-storage",
                         "contacts-migration", "model-servers"),
                        (mail_network, storage_network, calendar_network, external_network, migration_network, models_network)))
    # Applications installed from a source carry their egress bindings in their approval, so no approvals list.
    if KUBERNETES:
        # The AI plugin comes from the Administrative Shell and needs its document from the start: no server by default.
        delivered = model_servers_document(application_scope(organization, NAMESPACE + "ai"))
        if not delivered.exists():
            secure(delivered, "{}", 0o440, root.stat().st_uid)
        secure(root / "controller" / "application-inputs.json", {"egressProfiles": {profile: {} for profile in networks}})
        return
    destinations()
    secure(root / "controller" / "application-inputs.json", {"egressProfiles": {
        profile: {"composeNetwork": network, "destinationFile": f"/run/fp/egress/{profile}.json"}
        # AI is optional: without its network the profile is missing, and an installation of the plugin waits for it.
        for profile, network in networks.items() if network or profile != "model-servers"}})


COMMANDS = dict(publisher=publisher, provisioner=provisioner, storage=storage, broker=broker, policy=policy,
                administration=administration, installed=installed, directory=directory, inputs=inputs, approvals=approvals,
                **{"mail-servers": mail_servers, "files-external-storage": files_external_storage,
                   "contacts-migration": contacts_migration, "mail-public-hosts": mail_public_hosts,
                   "calendar-subscriptions": calendar_subscriptions, "model-servers": model_servers,
                   "audit-writers": audit_writers, "authorization-controller": authorization_controller,
                   "permission-events": permission_events,
                   "settings-gateway": settings_gateway, "services-gateway": services_gateway})
if len(sys.argv) < 2 or sys.argv[1] not in COMMANDS:
    raise SystemExit(__doc__)
COMMANDS[sys.argv[1]](*sys.argv[2:])
