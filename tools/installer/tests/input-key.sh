#!/usr/bin/env bash
# The installer gives the deployment controller an X25519 input key (PKCS#8 DER) and the administrative Gateway its
# raw public half (base64url, controllerInputKey), so administrator-entered plugin secrets sealed by the Gateway open
# only in the controller (PRD 0031 IN-3), and the 32-byte key from which the controller derives plugin database
# passwords on Kubernetes (IN-7). Usage: input-key.sh SECRETS_DIR IMAGE. Reads the installation's files in a
# network-less container and changes nothing.
set -euo pipefail
secrets=${1:?secrets directory} image=${2:?image with python and openssl}
docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges --user "$(id -u):$(id -g)" \
    -v "$secrets/controller:/controller:ro" -v "$secrets/admin:/admin:ro" -v "$secrets/app:/app:ro" "$image" python -I -c '
import base64, json, subprocess
key = subprocess.run(["openssl", "pkey", "-inform", "DER", "-in", "/controller/input-key.der", "-noout", "-text"],
                     check=True, capture_output=True, text=True).stdout
assert key.startswith("X25519 Private-Key"), "the controller input key is not an X25519 private key"
spki = subprocess.run(["openssl", "pkey", "-inform", "DER", "-in", "/controller/input-key.der", "-pubout", "-outform",
                       "DER"], check=True, capture_output=True).stdout
assert len(spki) == 44 and spki.startswith(bytes.fromhex("302a300506032b656e032100")), "unexpected public key encoding"
public = base64.urlsafe_b64encode(spki[12:]).rstrip(b"=").decode()
admin = json.load(open("/admin/gateway.json"))
assert admin.get("controllerInputKey") == public, "the administrative Gateway does not hold the controller public key"
assert "controllerInputKey" not in json.load(open("/app/gateway.json")), "the application Gateway must not seal inputs"
import os
assert os.stat("/controller/database-key").st_size == 32, "the controller database key is not 32 bytes"
print("PASS controller input key: X25519 private key in the controller, public half in the administrative Gateway only;"
      " 32-byte database key in the controller")
'
