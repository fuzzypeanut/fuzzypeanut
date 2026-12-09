"""Create initial credentials for a verified local installation."""
import fcntl
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import sys
import tempfile

APPLICATIONS = ("contacts", "calendar", "mail", "documents", "spreadsheets", "presentations", "files")


def add_app_credentials(root, uid):
    operator = root / "operator"
    for app in APPLICATIONS:
        for role in ("migration", "runtime"):
            password = secrets.token_hex(32)
            path = operator / f"{app}-{role}-password"
            with path.open("x") as output:
                output.write(password)
            os.chown(path, uid, 999)
            path.chmod(0o640)
            if role == "migration":
                path = operator / f"{app}-url"
                with path.open("x") as output:
                    output.write(f"postgresql://fp_{app}_migration:{password}@postgres/fp_{app}"
                                 "?sslmode=verify-full&sslrootcert=/bootstrap/ca.crt")
                os.chown(path, uid, 999)
                path.chmod(0o640)


def main():
    uid, gid = map(int, sys.argv[1:])
    root = Path("/installation")
    os.umask(0o077)
    metadata = json.loads((root / "verified-plan/plan.json").read_text())
    digest = metadata["manifestDigest"]
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
        raise ValueError("No verified suite input")
    with (root / ".initialize.lock").open("a") as lock:
        os.fchown(lock.fileno(), uid, gid)
        fcntl.flock(lock, fcntl.LOCK_EX)
        target = root / "runtime"
        if target.exists():
            if (target / "prepared-suite").read_text().strip() != digest:
                raise ValueError("Runtime belongs to a different verified input")
            print("Installation credentials already initialized.")
            return
        stage = Path(tempfile.mkdtemp(prefix=".runtime-", dir=root))
        try:
            subprocess.run([sys.executable, "/owner-dev-secrets.py", str(uid), str(gid)],
                           check=True, env={**os.environ, "FP_BOOTSTRAP_SECRET_ROOT": str(stage),
                                            "FP_BOOTSTRAP_GATEWAY_CLIENT": "1"})
            add_app_credentials(stage, uid)
            marker = stage / "prepared-suite"
            marker.write_text(digest + "\n")
            os.chown(marker, uid, gid)
            os.chown(stage, uid, gid)
            stage.rename(target)
        finally:
            if stage.exists():
                shutil.rmtree(stage)
    print("Installation credentials initialized. No workload was started.")


if __name__ == "__main__":
    main()
