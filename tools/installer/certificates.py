"""Check and reissue an installation's TLS certificates under its existing local certificate authority.

Runs as root in a disposable, network-less container with the private runtime directory at /owner.
  check DAYS     list every certificate and exit 1 if any expires within DAYS days
  reissue DAYS   renew each certificate that expires within DAYS days

Renewal keeps each existing private key, subject, subject alternative names and extended key usage, so clients
that pin nothing but the CA keep working, and it preserves every file's owner and mode. When the CA itself is
due, it is re-signed with its existing key and subject and every installed copy of the old CA is replaced; any
browser or workstation that trusts the CA must import the new copy. Client identity bundles (client.pem) are
rebuilt from their renewed certificate and key. The deployment controller's workload CA (PRD 0031) is re-signed by
the installation CA with its existing key; the workload certificates it issues are the controller's to renew, so
they are neither checked nor renewed here. No private key is printed or copied.
"""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from datetime import datetime, timezone

root = Path("/owner")
CA = root / "ca" / "cert.crt"
CA_KEY = root / "ca" / "private.key"
WORKLOAD_CA = root / "controller" / "workload-ca.crt"


def openssl(*args, data=None):
    return subprocess.run(["openssl", *map(str, args)], input=data, check=True, capture_output=True).stdout


def expiry(path):
    text = openssl("x509", "-in", path, "-noout", "-enddate").decode().strip().split("=", 1)[1]
    return datetime.strptime(text, "%b %d %H:%M:%S %Y %Z").replace(tzinfo=timezone.utc)


def replace(path, data):
    """Write data in place of path, keeping its owner and mode."""
    status = path.stat()
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as output:
        output.write(data)
    temporary = Path(output.name)
    os.chown(temporary, status.st_uid, status.st_gid)
    temporary.chmod(status.st_mode & 0o7777)
    temporary.replace(path)


def leaves():
    """Every leaf certificate issued by the installation CA, with its private key beside it."""
    for path in sorted(root.rglob("tls.crt")):
        if "backups" in path.parts or "workload-credentials" in path.parts or not (path.parent / "tls.key").exists():
            continue
        yield path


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
    with tempfile.TemporaryDirectory() as work:
        work = Path(work)
        (work / "ext").write_text(f"subjectAltName={names}\nbasicConstraints=critical,CA:FALSE\nextendedKeyUsage={usage}\n")
        openssl("req", "-new", "-key", path.parent / "tls.key", "-subj", subject, "-out", work / "csr")
        openssl("x509", "-req", "-in", work / "csr", "-CA", CA, "-CAkey", CA_KEY, "-CAcreateserial",
                "-CAserial", work / "serial", "-days", days, "-extfile", work / "ext", "-out", work / "crt")
        replace(path, (work / "crt").read_bytes())
    bundle = path.parent / "client.pem"
    alongside = {
        root / "ca" / "app-client": root / "app" / "client.pem",
        root / "ca" / "admin-client": root / "admin" / "settings-client.pem",
        root / "activator": root / "activator" / "client.pem",
    }
    target = alongside.get(path.parent, bundle if bundle.exists() else None)
    if target is not None and target.exists():
        replace(target, path.read_bytes() + (path.parent / "tls.key").read_bytes())


def renew_ca(days):
    old = CA.read_bytes()
    subject = openssl("x509", "-in", CA, "-noout", "-subject", "-nameopt", "compat").decode().strip().split("=", 1)[1]
    new = openssl("req", "-x509", "-new", "-key", CA_KEY, "-days", days, "-subj", subject,
                  "-addext", "basicConstraints=critical,CA:TRUE,pathlen:1", "-addext", "keyUsage=critical,keyCertSign,cRLSign")
    copies = [path for path in root.rglob("*") if path.is_file() and "backups" not in path.parts
              and path.stat().st_size == len(old) and path.read_bytes() == old]
    for path in copies:
        replace(path, new)
    return len(copies)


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
    command, days = sys.argv[1], int(sys.argv[2])
    now = datetime.now(timezone.utc)
    due = lambda path: (expiry(path) - now).days < days
    if command == "check":
        late = False
        for path in [CA, *([WORKLOAD_CA] if WORKLOAD_CA.exists() else []), *leaves()]:
            remaining = (expiry(path) - now).days
            late |= remaining < days
            print(f"{remaining:5d} days  {path.relative_to(root)}")
        sys.exit(1 if late else 0)
    if command != "reissue":
        raise SystemExit(__doc__)
    if due(CA):
        print(f"Renewed the certificate authority and {renew_ca(365)} installed copies of it. "
              "Import the new development-ca.crt wherever you trusted the old one.")
    if WORKLOAD_CA.exists() and due(WORKLOAD_CA):
        renew_workload_ca(365)
        print("Renewed the workload certificate authority.")
    renewed = [path for path in leaves() if due(path)]
    for path in renewed:
        renew(path, 90)
    print(f"Renewed {len(renewed)} certificates.")


if __name__ == "__main__":
    main()
