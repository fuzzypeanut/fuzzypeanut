"""Public parts of the official release keys (PRD 0040 R-4, R-5), as committed in tools/installer/official-release.json.

  fill OFFICIAL PUBLISHER_KEY INDEX_KEY    write the keys' public parts into OFFICIAL (the owner's follow-up commit)
  check OFFICIAL PUBLISHER_KEY INDEX_KEY   fail unless the keys' public parts equal OFFICIAL's
  pem OFFICIAL                             print the publisher public key as PEM
  trust OFFICIAL                           print the Registry trust file for the publisher key
  fingerprint OFFICIAL                     print the index key fingerprint

A key file is a PEM private key (the release secrets) or a PEM public key (`release-*.pub`). Only public parts are
printed or written, never key material.
"""
import base64
from hashlib import sha256
import json
from pathlib import Path
import re
import subprocess
import sys

# RFC 8410 SubjectPublicKeyInfo of an Ed25519 key, without the 32 key bytes.
PREFIX = bytes.fromhex("302a300506032b6570032100")


def raw_public(path):
    text = Path(path).read_text()
    public = "PUBLIC KEY" in text and "PRIVATE KEY" not in text
    der = subprocess.run(["openssl", "pkey", *(["-pubin"] if public else []), "-in", path, "-pubout",
                          "-outform", "DER"], check=True, capture_output=True).stdout
    if len(der) != 44 or not der.startswith(PREFIX):
        raise SystemExit(f"{path} is not an Ed25519 key")
    return der[len(PREFIX):]


def encoded(raw):
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def decoded(value):
    if not re.fullmatch(r"[A-Za-z0-9_-]{43}", value):
        raise SystemExit("official-release.json has no publisher public key yet (PRD 0040 owner actions 2 and 3: generate the keys, then `fill`)")
    return base64.urlsafe_b64decode(value + "=")


def public_parts(publisher_key, index_key):
    publisher = raw_public(publisher_key)
    return {"publicKey": encoded(publisher), "fingerprint": sha256(publisher).hexdigest(),
            "indexKeyFingerprint": sha256(raw_public(index_key)).hexdigest()}


def committed(official):
    document = json.loads(Path(official).read_text())
    publisher, source = document["publisher"], document["source"]
    raw = decoded(publisher["publicKey"])
    if sha256(raw).hexdigest() != publisher["fingerprint"]:
        raise SystemExit("official-release.json: the publisher fingerprint does not match its public key")
    if not re.fullmatch(r"[a-f0-9]{64}", source["indexKeyFingerprint"]):
        raise SystemExit("official-release.json has no index key fingerprint yet (PRD 0040 owner actions 2 and 3: generate the keys, then `fill`)")
    return document, raw


def fill(official, publisher_key, index_key):
    document = json.loads(Path(official).read_text())
    parts = public_parts(publisher_key, index_key)
    document["publisher"]["publicKey"] = parts["publicKey"]
    document["publisher"]["fingerprint"] = parts["fingerprint"]
    document["source"]["indexKeyFingerprint"] = parts["indexKeyFingerprint"]
    Path(official).write_text(json.dumps(document, indent=2) + "\n")


def check(official, publisher_key, index_key):
    document, _ = committed(official)
    parts = public_parts(publisher_key, index_key)
    if parts["publicKey"] != document["publisher"]["publicKey"]:
        raise SystemExit("The publisher signing key does not match the public key committed in official-release.json")
    if parts["indexKeyFingerprint"] != document["source"]["indexKeyFingerprint"]:
        raise SystemExit("The index signing key does not match the fingerprint committed in official-release.json")
    print(f"publisher {parts['fingerprint']}\nindex {parts['indexKeyFingerprint']}")


def pem(official):
    _, raw = committed(official)
    body = base64.b64encode(PREFIX + raw).decode()
    print(f"-----BEGIN PUBLIC KEY-----\n{body}\n-----END PUBLIC KEY-----")


def trust(official):
    document, _ = committed(official)
    publisher = document["publisher"]
    print(json.dumps({publisher["keyId"]: {"publisher": document["namespace"], "namespace": document["namespace"],
                                           "status": "active", "public_key": publisher["publicKey"]}}))


def fingerprint(official):
    document, _ = committed(official)
    print(document["source"]["indexKeyFingerprint"])


COMMANDS = {"fill": (fill, 3), "check": (check, 3), "pem": (pem, 1), "trust": (trust, 1),
            "fingerprint": (fingerprint, 1)}
if len(sys.argv) < 2 or sys.argv[1] not in COMMANDS or len(sys.argv) - 2 != COMMANDS[sys.argv[1]][1]:
    raise SystemExit(__doc__)
COMMANDS[sys.argv[1]][0](*sys.argv[2:])
