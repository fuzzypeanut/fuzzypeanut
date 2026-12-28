"""Puts the license notices of a frontend module inside the module itself (PRD 0061 N-2).

  attach NOTICES_TAR MODULE   append the bundle's FRONTEND-NOTICES.txt to MODULE as one legal comment
  check NOTICES_TAR MODULE    fail unless MODULE ends with exactly that comment

A signed plugin package serves one JavaScript file, so its notices cannot be a second file beside it. NOTICES_TAR is
the image's notice bundle, which notices.sh generated from the same source and lock file.
"""
from pathlib import Path
import sys
import tarfile

NAME = "FRONTEND-NOTICES.txt"
# The Gateway serves no larger module (module_asset in components/gateway/src/browser.rs).
LIMIT = 4 * 1024 * 1024


def comment(archive):
    with tarfile.open(archive, "r:") as bundle:
        found = [member for member in bundle if member.isfile() and member.name.removeprefix("./") == NAME]
        if len(found) != 1:
            raise SystemExit(f"{archive} holds no {NAME}")
        text = bundle.extractfile(found[0]).read().decode()
    if not text.strip():
        raise SystemExit(f"{archive}: {NAME} is empty")
    return ("\n/*! @license\n" + text.replace("*/", "* /").rstrip() + "\n*/\n").encode()


def main():
    if len(sys.argv) != 4 or sys.argv[1] not in ("attach", "check"):
        raise SystemExit(__doc__)
    notices, module = comment(sys.argv[2]), Path(sys.argv[3])
    content = module.read_bytes()
    if sys.argv[1] == "attach":
        if content.endswith(notices):
            raise SystemExit(f"{module} already carries its notices")
        content += notices
        module.write_bytes(content)
    if not content.endswith(notices) or len(content) == len(notices):
        raise SystemExit(f"{module} does not carry the notices of its bundle")
    if len(content) > LIMIT:
        raise SystemExit(f"{module} has {len(content)} bytes with its notices; the Gateway serves at most {LIMIT}")
    print(f"{module.name}: {len(content)} bytes, {len(notices)} of them notices")


main()
