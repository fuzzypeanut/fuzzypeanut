"""Check and reissue an installation's TLS certificates under its existing local certificate authority.

Runs as root in a disposable, network-less container with the private runtime directory at /owner.
  check DAYS     list every certificate and exit 1 if any expires within DAYS days
  reissue DAYS   if any certificate expires within DAYS days, renew all of them, so that they stay due together, and
                 each authority that would not outlive them by a month
  announce       tell the administrative Gateway, which shows it, when the first certificate expires

Renewal keeps each existing private key (also an authority's: the old and the new authority certificate verify the same
certificates, so nothing is cut off while one service or browser still has the old one), subject, subject alternative names and extended key usage, so clients
that pin nothing but the CA keep working, and it preserves every file's owner and mode. When the CA itself is
due, it is re-signed with its existing key and subject and every installed copy of the old CA is replaced; any
browser or workstation that trusts the CA must import the new copy. Client identity bundles (client.pem) are
rebuilt from their renewed certificate and key. The deployment controller's workload CA (PRD 0031) is re-signed by
the installation CA with its existing key. On Compose the application workloads' certificates are files in this
directory, and the controller never replaces a bundle that exists, so they are renewed here, under the workload CA.
On Kubernetes the controller issues them again whenever it creates a workload. No private key is printed or copied.
"""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from datetime import datetime, timezone

root = Path("/owner")
CA = root / "ca" / "cert.crt"
CA_KEY = root / "ca" / "private.key"
WORKLOAD_CA = root / "controller" / "workload-ca.crt"
LEAF_DAYS, CA_DAYS = 90, 365


def openssl(*args, data=None):
    return subprocess.run(["openssl", *map(str, args)], input=data, check=True, capture_output=True).stdout


def expiry(path):
    """When the first certificate in the file expires: a workload's file also holds the workload CA."""
    def end(certificate):
        text = openssl("x509", "-noout", "-enddate", data=certificate).decode().strip().split("=", 1)[1]
        return datetime.strptime(text, "%b %d %H:%M:%S %Y %Z").replace(tzinfo=timezone.utc)
    return min(map(end, re.findall(rb"-----BEGIN CERTIFICATE-----.+?-----END CERTIFICATE-----", path.read_bytes(), re.S)))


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
    return "workload-credentials" in path.parts


def issued_by(path, ca):
    """Whether CA signed the certificate, whatever their dates."""
    return ca.exists() and subprocess.run(["openssl", "verify", "-no_check_time", "-partial_chain", "-trusted", ca, path],
                                          capture_output=True).returncode == 0


def leaves():
    """Every leaf certificate issued by the installation CA or the workload CA, with its private key beside it."""
    for path in sorted(root.rglob("tls.crt")):
        if "backups" in path.parts or not (path.parent / "tls.key").exists():
            continue
        # The controller's unfinished bundles start with a dot. An operator's own bundle is the operator's to renew.
        if workload(path) and (path.parent.name.startswith(".") or not issued_by(path, WORKLOAD_CA)):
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
        replace(path, (work / "crt").read_bytes() + chain)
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
    # The object storage profile that Files receives holds the CA as a JSON string.
    inside, renewed = (json.dumps(pem.decode())[1:-1].encode() for pem in (old, new))
    for directory in (root / "application-inputs", root / "controller" / "egress"):
        for path in directory.rglob("*.json"):
            if inside in (data := path.read_bytes()):
                replace(path, data.replace(inside, renewed))
                copies.append(path)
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
    command = sys.argv[1]
    now = datetime.now(timezone.utc)
    ends = {path: expiry(path) for path in (CA, *([WORKLOAD_CA] if WORKLOAD_CA.exists() else []), *leaves())}
    if command == "announce":
        path = root / "admin" / "gateway.json"
        config = json.loads(path.read_text())
        updated = config | {"certificatesExpireAt": min(ends.values()).strftime("%Y-%m-%dT%H:%M:%SZ")}
        if updated != config:
            replace(path, json.dumps(updated).encode())
        return
    days = int(sys.argv[2])
    due = [path for path, end in ends.items() if (end - now).days < days]
    if command == "check":
        for path, end in ends.items():
            print(f"{(end - now).days:5d} days  {path.relative_to(root)}")
        sys.exit(1 if due else 0)
    if command != "reissue":
        raise SystemExit(__doc__)
    if not due:
        print("No certificate is due.")
        return
    outlived = lambda ca: (ends[ca] - now).days < LEAF_DAYS + 30
    if outlived(CA):
        print(f"Renewed the certificate authority and {renew_ca(CA_DAYS)} installed copies of it. "
              f"Import the new development-ca.crt wherever you trusted the old one, before {ends[CA]:%Y-%m-%d}.")
    if WORKLOAD_CA in ends and outlived(WORKLOAD_CA):
        renew_workload_ca(CA_DAYS)
        print("Renewed the workload certificate authority.")
    renewed = list(leaves())
    for path in renewed:
        renew(path, LEAF_DAYS)
    print(f"Renewed {len(renewed)} certificates.")


if __name__ == "__main__":
    main()
