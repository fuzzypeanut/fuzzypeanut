# Run only in the disposable Kubernetes trust-projection qualification.
import base64
import json
from pathlib import Path
import time
from uuid import uuid4
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

def encode(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=")

def data(value):
    return encode(json.dumps(value).encode())

keys = {name: Ed25519PrivateKey.generate() for name in ("old", "new")}
patch = Path("/tmp/out")

def token(kid, start):
    body = {"iss":"rollout-fixture", "aud":"fp.identity", "scope":"identity:inspect", "sub":"fixture",
            "iat":start, "nbf":start, "exp":start+30, "jti":str(uuid4())}
    prefix = data({"alg":"EdDSA","typ":"JWT","kid":kid}) + b"." + data(body)
    return (prefix + b"." + encode(keys[kid].sign(prefix))).decode()

base = json.loads(Path("/runtime/trust.json").read_bytes())
base["rollout-fixture"] = {"keys":{"old":"/run/fp/rollout-old.pub","new":"/run/fp/rollout-new.pub"},
                          "scopes":["identity:inspect"]}
secrets = {f"rollout-{name}.pub":k.public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo).decode()
           for name,k in keys.items()}
for name, contents in secrets.items():
    (patch / name).write_text(contents)
secrets["trust.json"] = json.dumps(base)
(patch / "trust.json").write_text(secrets["trust.json"])
(patch / "overlap.json").write_text(json.dumps({"stringData":secrets}))
del base["rollout-fixture"]["keys"]["old"]
(patch / "withdraw.json").write_text(json.dumps({"stringData":{"trust.json":json.dumps(base)}}))
now = int(time.time()) - 3
(patch / "tokens.json").write_text(json.dumps([(start, token("old",start), token("new",start))
    for start in range(now, now+1200, 15)]))
