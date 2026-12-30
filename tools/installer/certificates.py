"""Check and reissue an installation's TLS certificates under its existing local certificate authority.

Runs as root in a disposable, network-less container with the private runtime directory at /owner.
  check DAYS     list every certificate and exit 1 if one is due: it expires within DAYS days, it is not valid yet
                 (the clock was wrong), or an installed copy of the CA is not the current one (not with DAYS 0); exit 3 if a link stands among them
  reissue DAYS   if one is due, renew all of them, so that they stay due together, and each authority that would not
                 outlive them by a month
  announce [new] tell the administrative Gateway, which shows it, when the first certificate expires; without new, only
                 a Gateway that was told before

Renewal keeps each existing private key (also an authority's: the old and the new authority certificate verify the same
certificates, so nothing is cut off while one service or browser still has the old one), subject, subject alternative names and extended key usage, so clients
that pin nothing but the CA keep working, and it preserves every file's owner and mode. When the CA itself is
due, it is re-signed with its existing key and subject and every installed copy of the old CA is replaced; any
browser or workstation that trusts the CA must import the new copy. Client identity bundles (client.pem) are
rebuilt from their renewed certificate and key. The deployment controller's workload CA (PRD 0031) is re-signed by
the installation CA with its existing key. On Compose the application workloads' certificates are files in this
directory, and the controller never replaces a bundle that exists, so they are renewed here, under the workload CA.
On Kubernetes the controller issues them again whenever it creates a workload. No private key is printed or copied.

Only the installer's own directories and the workloads' credentials are read, never a directory that a service of the
platform fills (packages, sources). A certificate is renewed only if the installation's authority issued it for the key
beside it, and no symbolic link is followed. Any other certificate there is the operator's own: check lists it with its
end, and the operator renews it.
"""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from datetime import datetime, timedelta, timezone

root = Path("/owner")
CA = root / "ca" / "cert.crt"
CA_KEY = root / "ca" / "private.key"
WORKLOAD_CA = root / "controller" / "workload-ca.crt"
LEAF_DAYS, CA_DAYS = 90, 365
# The directories with a tls.crt and tls.key that the installer issued (owner-dev-secrets.py, configure.py).
PLATFORM = [root / name for name in (
    "postgres", "identity", "fp-auth", "admin-auth", "oidc-app", "oidc-admin", "authorization", "audit", "registry",
    "app", "admin", "activator", "storage", "ca/app-client", "ca/admin-client",
    "ca/gateway-services")]
# Where a certificate and its key are installed together.
CLIENTS = {
    root / "ca" / "app-client": root / "app" / "client.pem",
    root / "ca" / "admin-client": root / "admin" / "settings-client.pem",
    root / "activator": root / "activator" / "client.pem",
    root / "ca" / "gateway-services": root / "app" / "services.pem",
}
PEM = re.compile(rb"-----BEGIN CERTIFICATE-----.+?-----END CERTIFICATE-----", re.S)


def openssl(*args, data=None):
    return subprocess.run(["openssl", *map(str, args)], input=data, check=True, capture_output=True).stdout


def lifetime(path):
    """From when until when every certificate in the file is valid: a workload's file also holds the workload CA."""
    starts, ends = [], []
    for certificate in PEM.findall(path.read_bytes()):
        for line in openssl("x509", "-noout", "-dates", data=certificate).decode().splitlines():
            name, _, text = line.partition("=")
            moment = datetime.strptime(text.strip(), "%b %d %H:%M:%S %Y %Z").replace(tzinfo=timezone.utc)
            (starts if name == "notBefore" else ends).append(moment)
    if not ends:
        raise ValueError(f"{path} holds no certificate")
    return max(starts), min(ends)


def linked(path):
    return any(part.is_symlink() for part in (path, *path.parents) if part != root and part.is_relative_to(root))


def own_file(path):
    """Whether this file of the installer exists. A link in its place is refused."""
    if linked(path):
        print(f"{path.relative_to(root)} is or lies behind a symbolic link. Remove the link.", file=sys.stderr)
        sys.exit(3)
    return path.is_file()


def replace(path, data):
    """Write data in place of path, keeping its owner and mode."""
    status = path.stat()
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as output:
        output.write(data)
    temporary = Path(output.name)
    os.chown(temporary, status.st_uid, status.st_gid)
    temporary.chmod(status.st_mode & 0o7777)
    temporary.replace(path)


def workload(path):
    return path.parent.parent == root / "workload-credentials"


def workloads():
    """The workloads' credential directories. The controller's unfinished ones start with a dot."""
    parent = root / "workload-credentials"
    if linked(parent) or not parent.is_dir():
        return []
    return sorted(path for path in parent.iterdir() if not path.name.startswith(".") and path.is_dir())


def issued_by(path, ca):
    """Whether CA signed the certificate, whatever their dates."""
    return ca.exists() and subprocess.run(["openssl", "verify", "-no_check_time", "-partial_chain", "-trusted", ca, path],
                                          capture_output=True).returncode == 0


def belongs(path):
    """Whether the certificate was issued for the key beside it."""
    try:
        return (openssl("x509", "-in", path, "-noout", "-pubkey") ==
                openssl("pkey", "-in", path.parent / "tls.key", "-pubout"))
    except subprocess.CalledProcessError:
        return False


def certificates():
    """Every leaf certificate, and whether the installation issued it, so that it can be renewed here."""
    for directory in PLATFORM:
        path, key = directory / "tls.crt", directory / "tls.key"
        if own_file(path) and own_file(key):
            if directory in CLIENTS:
                own_file(CLIENTS[directory])
            yield path, issued_by(path, CA) and belongs(path)
    for directory in workloads():
        path, key = directory / "tls.crt", directory / "tls.key"
        if linked(path) or linked(key):
            yield path, False
        elif path.is_file() and key.is_file():
            yield path, issued_by(path, WORKLOAD_CA) and belongs(path)


def leaves():
    return [path for path, issued in certificates() if issued]


def extensions(path):
    text = openssl("x509", "-in", path, "-noout", "-ext", "subjectAltName,extendedKeyUsage").decode()
    names = usage = ""
    lines = [line.strip() for line in text.splitlines()]
    for index, line in enumerate(lines):
        if line.startswith("X509v3 Subject Alternative Name"):
            names = lines[index + 1].replace(" ", "")
        if line.startswith("X509v3 Extended Key Usage"):
            usage = ",".join({"TLS Web Server Authentication": "serverAuth",
                              "TLS Web Client Authentication": "clientAuth"}[v.strip()]
                             for v in lines[index + 1].split(","))
    if not names or not usage:
        raise ValueError(f"{path} lacks subject alternative names or extended key usage")
    return names, usage


def renew(path, days):
    names, usage = extensions(path)
    subject = openssl("x509", "-in", path, "-noout", "-subject", "-nameopt", "compat").decode().strip().split("=", 1)[1]
    ca, key, chain, more = CA, CA_KEY, b"", ""
    if workload(path):
        # As the controller issues them (enroll.rs): the file carries the workload CA too.
        ca, key, chain = WORKLOAD_CA, WORKLOAD_CA.with_suffix(".key"), WORKLOAD_CA.read_bytes()
        more = "keyUsage=critical,digitalSignature\nauthorityKeyIdentifier=keyid\n"
    with tempfile.TemporaryDirectory() as work:
        work = Path(work)
        (work / "ext").write_text(f"subjectAltName={names}\nbasicConstraints=critical,CA:FALSE\nextendedKeyUsage={usage}\n{more}")
        openssl("req", "-new", "-key", path.parent / "tls.key", "-subj", subject, "-out", work / "csr")
        openssl("x509", "-req", "-in", work / "csr", "-CA", ca, "-CAkey", key, "-CAcreateserial",
                "-CAserial", work / "serial", "-days", days, "-extfile", work / "ext", "-out", work / "crt")
        renewed = (work / "crt").read_bytes() + chain
    # The certificate itself comes last: if this is interrupted, it is still due.
    if path.parent in CLIENTS and own_file(CLIENTS[path.parent]):
        replace(CLIENTS[path.parent], renewed + (path.parent / "tls.key").read_bytes())
    replace(path, renewed)


def public_key(certificate):
    return openssl("x509", "-noout", "-pubkey", data=certificate)


def with_ca(data, certificate):
    """Data with this certificate in place of each of the CA's, also inside a JSON string, or None if it holds none."""
    found = False

    def exchange(match):
        nonlocal found
        text = match[0].replace(b"\\n", b"\n")
        try:
            if public_key(text) != public_key(certificate):
                return match[0]
        except subprocess.CalledProcessError:
            return match[0]
        found = True
        pem = certificate.strip()
        return pem.replace(b"\n", b"\\n") if b"\\n" in match[0] else pem

    changed = PEM.sub(exchange, data)
    return changed if found else None


def copies():
    """The files that hold a copy of the CA certificate, of whatever date."""
    files = [root / "development-ca.crt"]
    files += [directory / "ca.crt" for directory in (*PLATFORM, root / "operator", root / "controller")]
    # The object storage profile that Files receives holds the CA as a JSON string.
    files += sorted((root / "controller" / "egress").glob("*.json"))
    files = [path for path in files if own_file(path)]
    services = [directory / "gateway-ca.crt" for directory in workloads()]
    services += sorted((root / "application-inputs").glob("*/*.json"))
    files += [path for path in services if not linked(path) and path.is_file()]
    return [path for path in files if with_ca(path.read_bytes(), CA.read_bytes()) is not None]


def stale():
    ca = CA.read_bytes()
    return [path for path in copies() if with_ca(data := path.read_bytes(), ca) != data]


def install_ca(certificate):
    installed = copies()
    for path in installed:
        replace(path, with_ca(path.read_bytes(), certificate))
    return len(installed)


def renew_ca(days):
    subject = openssl("x509", "-in", CA, "-noout", "-subject", "-nameopt", "compat").decode().strip().split("=", 1)[1]
    new = openssl("req", "-x509", "-new", "-key", CA_KEY, "-days", days, "-subj", subject,
                  "-addext", "basicConstraints=critical,CA:TRUE,pathlen:1", "-addext", "keyUsage=critical,keyCertSign,cRLSign")
    # The CA's own file comes last: if this is interrupted, the copies differ from it and are due.
    count = install_ca(new)
    replace(CA, new)
    return count


def renew_workload_ca(days):
    subject = openssl("x509", "-in", WORKLOAD_CA, "-noout", "-subject", "-nameopt", "compat").decode().strip().split("=", 1)[1]
    with tempfile.TemporaryDirectory() as work:
        work = Path(work)
        (work / "ext").write_text("basicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\n"
                                  "extendedKeyUsage=serverAuth\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid\n")
        openssl("req", "-new", "-key", WORKLOAD_CA.with_suffix(".key"), "-subj", subject, "-out", work / "csr")
        openssl("x509", "-req", "-in", work / "csr", "-CA", CA, "-CAkey", CA_KEY, "-CAcreateserial",
                "-CAserial", work / "serial", "-days", days, "-extfile", work / "ext", "-out", work / "crt")
        replace(WORKLOAD_CA, (work / "crt").read_bytes())


def main():
    command = sys.argv[1]
    now = datetime.now(timezone.utc)
    own_file(CA), own_file(CA_KEY), own_file(WORKLOAD_CA.with_suffix(".key"))
    authorities = [CA, *([WORKLOAD_CA] if own_file(WORKLOAD_CA) else [])]
    found = list(certificates())
    valid = {path: lifetime(path) for path in (*authorities, *(path for path, issued in found if issued))}
    others = [path for path, issued in found if not issued]
    old = stale()
    valid |= {path: lifetime(path) for path in old if path.suffix == ".crt"}
    if command == "announce":
        path = root / "admin" / "gateway.json"
        config = json.loads(path.read_text())
        if "certificatesExpireAt" not in config and sys.argv[2:] != ["new"]:
            return
        updated = config | {"certificatesExpireAt": min(end for _, end in valid.values()).strftime("%Y-%m-%dT%H:%M:%SZ")}
        if updated != config:
            replace(path, json.dumps(updated).encode())
        return
    days = int(sys.argv[2])

    def ends_within(path, days):
        start, end = valid[path]
        return (end - now).days < days or start > now + timedelta(minutes=5)

    due = [path for path in valid if ends_within(path, days)] + (old if days > 0 else [])
    if command == "check":
        for path, (start, end) in valid.items():
            note = "  not valid yet" if start > now + timedelta(minutes=5) else "  not the current authority" if path in old else ""
            print(f"{(end - now).days:5d} days  {path.relative_to(root)}{note}")
        for path in old:
            if path not in valid:
                print(f"    ? days  {path.relative_to(root)}  not the current authority")
        for path in others:
            try:
                left = "?" if linked(path) else (lifetime(path)[1] - now).days
            except (ValueError, OSError, subprocess.CalledProcessError):
                left = "?"
            print(f"{left:>5} days  {path.relative_to(root)}  not issued here, yours to renew")
        sys.exit(1 if due else 0)
    if command != "reissue":
        raise SystemExit(__doc__)
    if not due:
        print("No certificate is due.")
        return
    if ends_within(CA, LEAF_DAYS + 30):
        print(f"Renewed the certificate authority and {renew_ca(CA_DAYS)} installed copies of it. "
              f"Import the new development-ca.crt wherever you trusted the old one, before {valid[CA][1]:%Y-%m-%d}.")
    elif old:
        install_ca(CA.read_bytes())
        print("Completed an earlier renewal of the certificate authority. Import development-ca.crt wherever you trusted an older one.")
    if WORKLOAD_CA in valid and ends_within(WORKLOAD_CA, LEAF_DAYS + 30):
        renew_workload_ca(CA_DAYS)
        print("Renewed the workload certificate authority.")
    renewed = [path for path, issued in found if issued]
    for path in renewed:
        renew(path, LEAF_DAYS)
    print(f"Renewed {len(renewed)} certificates.")
    for path in others:
        print(f"Not renewed, because this installation did not issue it for the key beside it: {path.relative_to(root)}")


if __name__ == "__main__":
    main()
