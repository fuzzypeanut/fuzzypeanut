"""Check captured runtime logs against known disposable credential material."""
import sys
from pathlib import Path

fixture = Path("/fixture")
paths = [Path("/admin-password"), *fixture.glob("*-password"), *fixture.glob("*-migration"), *fixture.glob("*-runtime")]
if len(paths) < 7:
    raise SystemExit("Expected test credential fixtures are missing")
log = sys.stdin.buffer.read()
if not log.strip():
    raise SystemExit("No runtime logs captured")
for path in paths:
    if path.read_bytes().strip() in log:
        raise SystemExit("Credential detected in runtime logs")
if any(marker in log for marker in (
    b"-----BEGIN PRIVATE KEY-----", b"-----BEGIN RSA PRIVATE KEY-----"
)):
    raise SystemExit("Private key marker detected in runtime logs")
print("PASS captured logs contain no known fixture credentials or private-key markers")
