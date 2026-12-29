#!/usr/bin/env bash
# certificates.py renews what is due and only that: the platform's certificates, the application workloads' (Compose),
# both certificate authorities and every copy of the installation CA, also when all of them have expired. Disposable
# secrets in a network-less container; no installation.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
python_image=$(sed -n 's/^python_image=//p' tools/installer/suite.sh)
docker run --rm -i --network none --tmpfs /owner -e FP_BOOTSTRAP_GATEWAY_CLIENT=1 \
    -v "$PWD/components/deploy/owner-dev-secrets.py:/generate.py:ro" -v "$PWD/tools/installer/certificates.py:/certificates.py:ro" \
    -v "$PWD/tools/installer/tests/age-certificates.py:/age.py:ro" "$python_image" python -B - <<'CHECK'
import json
import os
from pathlib import Path
import shutil
import subprocess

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


before = state()
assert run("/certificates.py", "check", 30).returncode == 0
assert run("/certificates.py", "reissue", 30).returncode == 0
assert not changed(before)
print("PASS a renewal changes nothing before anything is due")

subprocess.run(["python", "-B", "/age.py", "leaves", "5"], check=True)
listed = run("/certificates.py", "check", 14)
assert listed.returncode == 1 and "fp.workload.a/tls.crt" in listed.stdout and "fp.workload.b" not in listed.stdout, listed
assert run("/certificates.py", "check", 0).returncode == 0
before = state()
assert run("/certificates.py", "reissue", 30).returncode == 0
new = changed(before)
assert all(name.endswith(("/tls.crt", "client.pem")) for name in new), new
assert "workload-credentials/fp.workload.a/tls.crt" in new and not any("workload.b" in name or "workload.c" in name for name in new)
assert run("/certificates.py", "check", 30).returncode == 0
verify()
print("PASS certificates that are due are renewed with their keys, an application's under the workload CA; an operator's own bundle is left alone")

subprocess.run(["python", "-B", "/age.py", "all", "-1"], check=True)
assert run("/certificates.py", "check", 0).returncode == 1
renewed = run("/certificates.py", "reissue", 30)
assert renewed.returncode == 0 and "Renewed the certificate authority" in renewed.stdout, renewed
assert run("/certificates.py", "check", 30).returncode == 0
verify()
print("PASS after everything has expired, both authorities, every certificate and every copy of the CA are renewed")
CHECK
