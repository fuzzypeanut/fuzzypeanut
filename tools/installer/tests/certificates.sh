#!/usr/bin/env bash
# certificates.py renews what is due, what the installation itself issued, and only that: the platform's certificates, the application workloads' (Compose),
# both certificate authorities and every copy of the installation CA, also when all of them have expired. Disposable
# secrets in a network-less container; no installation.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
python_image=$(sed -n 's/^python_image=//p' tools/installer/suite.sh)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work"/{valid,expired}
docker run --rm -i --network none --tmpfs /owner -v "$work:/backups" -e FP_BOOTSTRAP_GATEWAY_CLIENT=1 \
    -v "$PWD/components/deploy/owner-dev-secrets.py:/generate.py:ro" -v "$PWD/tools/installer/certificates.py:/certificates.py:ro" \
    -v "$PWD/tools/installer/tests/age-certificates.py:/age.py:ro" "$python_image" python -B - <<'CHECK'
import json
import os
from datetime import datetime, timezone
from pathlib import Path
import shutil
import subprocess
import sys

owner = Path("/owner")
subprocess.run(["python", "/generate.py", "1000", "1000"], check=True)
ca, workload_ca = owner / "development-ca.crt", owner / "controller/workload-ca.crt"


def openssl(*args):
    return subprocess.run(["openssl", *map(str, args)], check=True, capture_output=True).stdout


def run(*args):
    return subprocess.run(["python", "-B", *map(str, args)], capture_output=True, text=True)


def bundle(name, signer, key):
    """A workload's credentials as the controller writes them (enroll.rs)."""
    directory = owner / "workload-credentials" / name
    directory.mkdir(parents=True)
    (directory / "ext").write_text("subjectAltName=DNS:fp-app\nbasicConstraints=critical,CA:FALSE\n"
                                   "keyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nauthorityKeyIdentifier=keyid\n")
    openssl("req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-subj", "/CN=" + "a" * 64,
            "-keyout", directory / "tls.key", "-out", directory / "csr")
    openssl("x509", "-req", "-in", directory / "csr", "-CA", signer, "-CAkey", key, "-days", 90,
            "-extfile", directory / "ext", "-out", directory / "tls.crt")
    (directory / "tls.crt").write_bytes((directory / "tls.crt").read_bytes() + signer.read_bytes())
    shutil.copy(ca, directory / "gateway-ca.crt")
    os.chown(directory / "tls.crt", 1000, 999)
    (directory / "tls.crt").chmod(0o640)
    return directory


app = bundle("fp.workload.a", workload_ca, owner / "controller/workload-ca.key")
openssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-subj", "/CN=other", "-days", 1,
        "-keyout", "/tmp/other.key", "-out", "/tmp/other.crt")
foreign = bundle("fp.workload.b", Path("/tmp/other.crt"), "/tmp/other.key")
unfinished = bundle(".fp.workload.c.partial", workload_ca, owner / "controller/workload-ca.key")
profile = owner / "application-inputs/fp-application-files/egress.files-object-storage.json"
profile.parent.mkdir(parents=True)
profile.write_text(json.dumps(dict(ca=ca.read_text(), bucket="files")))


def state():
    return {path: path.read_bytes() for path in owner.rglob("*") if path.is_file()}


def changed(before):
    return {str(path.relative_to(owner)) for path, data in state().items() if before.get(path) != data}


def verify():
    leaves = [path for path in owner.rglob("tls.crt") if path.parent not in (foreign, unfinished)]
    assert app / "tls.crt" in leaves and len(leaves) > 10, leaves
    for path in leaves:
        openssl("verify", "-x509_strict", "-CAfile", ca, "-untrusted", path, path)
        assert openssl("x509", "-in", path, "-noout", "-pubkey") == openssl("pkey", "-in", path.parent / "tls.key", "-pubout"), path
    assert (app / "tls.crt").read_bytes().endswith(workload_ca.read_bytes())
    status = (app / "tls.crt").stat()
    assert (status.st_uid, status.st_gid, status.st_mode & 0o777) == (1000, 999, 0o640)
    assert (app / "gateway-ca.crt").read_bytes() == ca.read_bytes()
    assert json.loads(profile.read_text()) == dict(ca=ca.read_text(), bucket="files")
    for name, directory in (("app/client.pem", "ca/app-client"), ("activator/client.pem", "activator")):
        assert (owner / name).read_bytes() == b"".join((owner / directory / f).read_bytes() for f in ("tls.crt", "tls.key"))




def backup(name):
    """A backup's archive of the private directory, as suite.sh writes it."""
    subprocess.run(["tar", "czf", f"/backups/{name}/installation.tar.gz", "--transform", "s|^owner|runtime|", "-C", "/", "owner"], check=True)


before = state()
before_admin = ((owner / "admin/gateway.json").stat().st_uid, (owner / "admin/gateway.json").stat().st_mode & 0o777)
assert run("/certificates.py", "check", 30).returncode == 0
assert run("/certificates.py", "reissue", 30).returncode == 0
assert not changed(before)
print("PASS a renewal changes nothing before anything is due")

subprocess.run(["python", "-B", "/age.py", "leaves", "5"], check=True)
listed = run("/certificates.py", "check", 14)
assert listed.returncode == 1 and "fp.workload.a/tls.crt" in listed.stdout and any(
    "fp.workload.b/tls.crt" in line and "yours to renew" in line and line.split()[0].isdigit() for line in listed.stdout.splitlines()), listed
assert run("/certificates.py", "check", 0).returncode == 0
before = state()
assert run("/certificates.py", "reissue", 30).returncode == 0
new = changed(before)
assert all(name.endswith(("/tls.crt", "client.pem")) for name in new), new
assert "workload-credentials/fp.workload.a/tls.crt" in new and not any("workload.b" in name or "workload.c" in name for name in new)
assert run("/certificates.py", "check", 30).returncode == 0
verify()
print("PASS certificates that are due are renewed with their keys, an application's under the workload CA; an operator's own bundle is left alone")

# One due certificate renews all, so that one renewal in 90 days is enough.
subprocess.run(["python", "-B", "/age.py", "ca/app-client", "20"], check=True)
before = state()
assert run("/certificates.py", "reissue", 30).returncode == 0
assert changed(before) == new, changed(before) ^ new
print("PASS one certificate that is due renews all of them, so that they stay due together")

run("/certificates.py", "announce", "new")
gateway = owner / "admin/gateway.json"
announced = json.loads(gateway.read_text())["certificatesExpireAt"]
days = (datetime.fromisoformat(announced) - datetime.now(timezone.utc)).days
assert days == 89 and (gateway.stat().st_uid, gateway.stat().st_mode & 0o777) == before_admin, (announced, days)
print("PASS the administrative Gateway learns when the first certificate expires")

# The authorities are renewed before a new certificate could outlive them. Until the old one ends, a service or browser
# that still has it and one that has the new one accept the same certificates, old and new.
subprocess.run(["python", "-B", "/age.py", "authorities", "100"], check=True)
old_ca, old_workload_ca, old_leaves = Path("/tmp/old-ca.crt"), Path("/tmp/old-workload-ca.crt"), {}
shutil.copy(ca, old_ca)
shutil.copy(workload_ca, old_workload_ca)
for name in ("identity", "workload-credentials/fp.workload.a"):
    old_leaves[name] = Path("/tmp") / (name.replace("/", "-") + ".crt")
    shutil.copy(owner / name / "tls.crt", old_leaves[name])
assert run("/certificates.py", "check", 30).returncode == 0
assert run("/certificates.py", "reissue", 91).returncode == 0
assert ca.read_bytes() != old_ca.read_bytes() and workload_ca.read_bytes() != old_workload_ca.read_bytes()
verify()
for anchor in (ca, old_ca):
    for middle in (workload_ca, old_workload_ca):
        for name, old in old_leaves.items():
            for leaf in (old, owner / name / "tls.crt"):
                openssl("verify", "-x509_strict", "-CAfile", anchor, "-untrusted", middle, leaf)
print("PASS an authority is renewed while the old one is valid, and each of the two verifies the old and the new certificates")

subprocess.run(["python", "-B", "/age.py", "all", "-1"], check=True)
backup("expired")
assert run("/certificates.py", "check", 0).returncode == 1
renewed = run("/certificates.py", "reissue", 30)
assert renewed.returncode == 0 and "Renewed the certificate authority" in renewed.stdout, renewed
assert run("/certificates.py", "check", 30).returncode == 0
verify()
backup("valid")
print("PASS after everything has expired, both authorities, every certificate and every copy of the CA are renewed")

# Only the installer's own directories count, and there only a certificate that the installation issued for the key beside it.
sys.path.insert(0, "/")
import certificates


def forged(directory, days=1):
    directory.mkdir(parents=True)
    openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", days, "-subj", "/CN=identity", "-addext",
            "subjectAltName=DNS:identity", "-addext", "extendedKeyUsage=serverAuth", "-keyout", directory / "tls.key",
            "-out", directory / "tls.crt")


issued = {path for path in owner.rglob("tls.crt") if path.parent not in (foreign, unfinished)}
assert set(certificates.leaves()) == issued, issued ^ set(certificates.leaves())
holding = {path for path in owner.rglob("*") if path.is_file() and path.parent != unfinished and certificates.with_ca(path.read_bytes(), ca.read_bytes()) is not None}
assert set(certificates.copies()) | {certificates.CA} == holding, holding ^ set(certificates.copies())

for name in ("packages/a", "sources/b", "application-inputs/c", "new"):
    forged(owner / name)
(owner / "packages/malformed").mkdir()
for name in ("tls.crt", "tls.key"):
    (owner / "packages/malformed" / name).write_text("x")
(owner / "packages/linked").mkdir()
(owner / "packages/linked/tls.key").symlink_to("../../ca/private.key")
shutil.copy(owner / "identity/tls.crt", owner / "packages/linked/tls.crt")
(owner / "packages/linked/client.pem").write_text("x")
(owner / "packages/ca.crt").write_bytes(old_ca.read_bytes())
other_key = owner / "workload-credentials/fp.workload.d"
forged(other_key)
shutil.copy(app / "tls.crt", other_key / "tls.crt")
(owner / "workload-credentials/fp.workload.e").symlink_to(app)
before = state()
listed = run("/certificates.py", "check", 35)
assert listed.returncode == 0 and "packages" not in listed.stdout, listed
renewed = run("/certificates.py", "reissue", 91)
assert renewed.returncode == 0, renewed
new = changed(before)
assert "identity/tls.crt" in new and not any(name.startswith(("packages/", "sources/", "application-inputs/c", "new/", "workload-credentials/fp.workload.d")) for name in new), new
assert all(name in renewed.stdout for name in ("fp.workload.b", "fp.workload.d", "fp.workload.e")), renewed
for name in ("packages", "sources", "new", "workload-credentials/fp.workload.d", "application-inputs/c"):
    shutil.rmtree(owner / name)
(owner / "workload-credentials/fp.workload.e").unlink()
verify()
print("PASS directories that services write to are never read, and a certificate for another key or behind a link is not renewed")

for name in ("identity/tls.key", "activator/client.pem", "registry/ca.crt", "audit"):
    path, aside = owner / name, Path("/owner/aside")
    path.rename(aside)
    path.symlink_to(aside)
    before = state()
    for arguments in (("check", 35), ("reissue", 91)):
        refused = run("/certificates.py", *arguments)
        assert refused.returncode != 0 and "symbolic link" in refused.stderr, (name, refused)
    assert not changed(before), name
    path.unlink()
    aside.rename(path)
print("PASS a symbolic link among the installer's own files is refused before anything changes")

# Interrupted at any file, the renewal of an authority is completed by the next one.
real = certificates.replace
for stop in (1, len(certificates.copies()), len(certificates.copies()) + 1):
    subprocess.run(["python", "-B", "/age.py", "authorities", "100"], check=True)
    done = []

    def interrupted(path, data):
        if len(done) == stop:
            raise KeyboardInterrupt
        real(path, data)
        done.append(path)

    certificates.replace = interrupted
    try:
        certificates.renew_ca(365)
    except KeyboardInterrupt:
        assert stop <= len(certificates.copies())
    certificates.replace = real
    mixed = 0 < stop <= len(certificates.copies())
    listed = run("/certificates.py", "check", 35)
    assert listed.returncode == (1 if mixed else 0) and ("not the current authority" in listed.stdout) == mixed, (stop, listed)
    assert run("/certificates.py", "check", 0).returncode == 0
    assert run("/certificates.py", "reissue", 35).returncode == 0
    assert run("/certificates.py", "check", 35).returncode == 0 and not certificates.stale(), stop
    if mixed:
        verify()
(owner / "audit/ca.crt").write_bytes(old_ca.read_bytes())
assert run("/certificates.py", "check", 35).returncode == 1
before = ca.read_bytes()
assert run("/certificates.py", "reissue", 35).returncode == 0 and ca.read_bytes() == before
verify()
print("PASS an interrupted renewal of the authority is due and is completed")

# The host's clock was ahead when these were issued.
subprocess.run(["python", "-B", "/age.py", "all", "400", "10"], check=True)
listed = run("/certificates.py", "check", 0)
assert listed.returncode == 1 and "not valid yet" in listed.stdout, listed
assert run("/certificates.py", "reissue", 35).returncode == 0
assert run("/certificates.py", "check", 35).returncode == 0
verify()
print("PASS certificates that are not valid yet are renewed")

config = json.loads(gateway.read_text())
del config["certificatesExpireAt"]
gateway.write_text(json.dumps(config))
run("/certificates.py", "announce")
assert "certificatesExpireAt" not in json.loads(gateway.read_text())
run("/certificates.py", "announce", "new")
assert "certificatesExpireAt" in json.loads(gateway.read_text())
print("PASS a Gateway that may not know the date is not told it")
CHECK

# A rollback with an earlier installer that does not renew certificates is refused if those in its backup have expired.
# shellcheck disable=SC1090
source <(sed -n '/^renewable_backup()/,/^}/p' tools/installer/suite.sh)
# shellcheck disable=SC2034
checkout=$PWD installer=tools/installer
echo 'start_platform() {' >"$work/earlier.sh"
target=$work/valid
renewable_backup "$work/earlier.sh"
target=$work/expired
if renewable_backup "$work/earlier.sh"; then echo 'a backup with expired certificates was accepted' >&2; exit 1; fi
renewable_backup tools/installer/suite.sh
target=$work/none
renewable_backup "$work/earlier.sh"
echo 'PASS a backup with expired certificates is refused only for an installer that does not renew them'
