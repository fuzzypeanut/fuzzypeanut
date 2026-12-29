#!/usr/bin/env bash
# PRD 0102: who gets which application permission from the installer, without a platform (test-application-permissions.py).
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
python_image=$(sed -n 's/^python_image=//p' tools/installer/suite.sh)
docker run --rm --network none --tmpfs /owner -v "$PWD/tools/installer/configure.py:/configure.py:ro" \
    -v "$PWD/tools/installer/test-application-permissions.py:/test.py:ro" "$python_image" python -B /test.py
