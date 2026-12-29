"""Public parts of the official release keys (PRD 0040 R-4, R-5, R-11), as committed in tools/installer/official-release.json.

  fill OFFICIAL PUBLISHER_KEY INDEX_KEY    write the keys' public parts into OFFICIAL (the owner's follow-up commit)
  check OFFICIAL PUBLISHER_KEY INDEX_KEY   fail unless the keys' public parts equal OFFICIAL's signing keys
  check-index OFFICIAL INDEX_KEY           the same for the index key alone, which the weekly re-signing holds
  pem OFFICIAL                             print the signing publisher public key as PEM
  trust OFFICIAL                           print the Registry trust file: every committed publisher key, active
  fingerprint OFFICIAL                     print the index key fingerprint

Rotation and revocation (docs/release-keys.md). `publisher` is the key releases are signed with; `overlapPublishers`
are further keys that installations trust for the same namespace during a rotation. A key ID is never reused: the
Registry keeps every key it ever trusted under its ID and can only mark it revoked.

  add-publisher OFFICIAL PUBLIC_KEY KEY_ID   commit a new publisher key beside the signing key (trusted, not signing)
  sign-with OFFICIAL KEY_ID                  make the committed key KEY_ID the signing key; the old one stays trusted
  remove-publisher OFFICIAL KEY_ID           remove a key that no longer signs from the committed trust
  revoke-publisher OFFICIAL KEY_ID           the same for a compromised key, which is also named in
                                             `revokedPublishers`: a rollback does not trust it again (PRD 0095 R-19)
  index-key OFFICIAL INDEX_KEY KEY_ID        commit a new index key: its fingerprint and key ID replace the old ones
  previous OFFICIAL SUITE_JSON INDEX_JSON    name the published release made before a change of the signing or index
                                             key, and its index: only these are still read with the release's own
                                             keys (PRD 0095 R-10)
  select OFFICIAL KEY KEY                    print which of the two publisher secrets (FP_RELEASE_PUBLISHER_KEY and
                                             FP_RELEASE_PUBLISHER_KEY_NEXT; empty when unset) is the signing key

Every command refuses a file whose channel, notice, source name and key IDs do not belong
together (PRD 0095 R-4, R-10): stable key IDs begin with org.fuzzypeanut.stable-, and no development release is signed
with such a key. The IDs are labels; what keeps the channels apart is that each has its own keys.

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
KEY_ID = re.compile(r"[A-Za-z0-9._:-]{1,128}")
# Each channel's notice and source name. suite.json, install.sh and the signed index carry them.
CHANNELS = {"development": ("development release, not for production", "fuzzypeanut-development-not-for-production"),
            "stable": ("stable release", "fuzzypeanut-stable")}
STABLE_KEY_ID = "org.fuzzypeanut.stable-"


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


def load(official):
    document = json.loads(Path(official).read_text())
    document.setdefault("overlapPublishers", [])
    document.setdefault("revokedPublishers", [])
    return document


def publishers(document):
    """Every committed publisher key, the signing key first."""
    return [document["publisher"], *document["overlapPublishers"]]


def validate_channel(document):
    channel, source = document.get("channel"), document["source"]
    if channel not in CHANNELS or (document.get("notice"), source["name"]) != CHANNELS[channel]:
        raise SystemExit("official-release.json: the notice and source name do not belong to its channel")
    # The last development release also trusts, but never signs with, the stable key (PRD 0095 R-11).
    checked = [document["publisher"], *(document["overlapPublishers"] if channel == "stable" else [])]
    for key_id in (*(publisher["keyId"] for publisher in checked), source["indexKeyId"]):
        if key_id.startswith(STABLE_KEY_ID) != (channel == "stable"):
            raise SystemExit(f"official-release.json: {key_id} is not a {channel} key")


def validate(document):
    validate_channel(document)
    seen = set()
    for publisher in publishers(document):
        raw = decoded(publisher["publicKey"])
        if sha256(raw).hexdigest() != publisher["fingerprint"]:
            raise SystemExit(f"official-release.json: the fingerprint of {publisher['keyId']} does not match its public key")
        if not KEY_ID.fullmatch(publisher["keyId"]) or {publisher["keyId"], publisher["publicKey"]} & seen:
            raise SystemExit(f"official-release.json: {publisher['keyId']} repeats a key ID or key, or is invalid")
        seen |= {publisher["keyId"], publisher["publicKey"]}
    revoked = document["revokedPublishers"]
    if not all(isinstance(key_id, str) and KEY_ID.fullmatch(key_id) for key_id in revoked) \
            or len(set(revoked)) != len(revoked) or seen & set(revoked):
        raise SystemExit("official-release.json: revokedPublishers holds a repeated, invalid or still committed key ID")
    # The index too: an old index key that was stolen could otherwise sign one without the revocations.
    named = [document.get(field) for field in ("previousSuite", "previousIndex") if field in document]
    if named and (len(named) != 2 or not all(isinstance(value, str) and re.fullmatch(r"sha256:[a-f0-9]{64}", value) for value in named)):
        raise SystemExit("official-release.json: previousSuite and previousIndex must be the digests of one release's suite.json and index.json")
    if not re.fullmatch(r"[a-f0-9]{64}", document["source"]["indexKeyFingerprint"]):
        raise SystemExit("official-release.json has no index key fingerprint yet (PRD 0040 owner actions 2 and 3: generate the keys, then `fill`)")
    return document


def committed(official):
    document = validate(load(official))
    return document, decoded(document["publisher"]["publicKey"])


def save(official, document):
    Path(official).write_text(json.dumps(validate(document), indent=2) + "\n")


def fill(official, publisher_key, index_key):
    document = load(official)
    parts = public_parts(publisher_key, index_key)
    document["publisher"]["publicKey"] = parts["publicKey"]
    document["publisher"]["fingerprint"] = parts["fingerprint"]
    document["source"]["indexKeyFingerprint"] = parts["indexKeyFingerprint"]
    save(official, document)


def check(official, publisher_key, index_key):
    document, _ = committed(official)
    parts = public_parts(publisher_key, index_key)
    if parts["publicKey"] != document["publisher"]["publicKey"]:
        raise SystemExit("The publisher signing key does not match the public key committed in official-release.json")
    if parts["indexKeyFingerprint"] != document["source"]["indexKeyFingerprint"]:
        raise SystemExit("The index signing key does not match the fingerprint committed in official-release.json")
    print(f"publisher {parts['fingerprint']}\nindex {parts['indexKeyFingerprint']}")


def check_index(official, index_key):
    document, _ = committed(official)
    if sha256(raw_public(index_key)).hexdigest() != document["source"]["indexKeyFingerprint"]:
        raise SystemExit("The index signing key does not match the fingerprint committed in official-release.json")


def pem(official):
    _, raw = committed(official)
    body = base64.b64encode(PREFIX + raw).decode()
    print(f"-----BEGIN PUBLIC KEY-----\n{body}\n-----END PUBLIC KEY-----")


def trust(official):
    document, _ = committed(official)
    namespace = document["namespace"]
    print(json.dumps({publisher["keyId"]: {"publisher": namespace, "namespace": namespace, "status": "active",
                                           "public_key": publisher["publicKey"]} for publisher in publishers(document)}))


def fingerprint(official):
    document, _ = committed(official)
    print(document["source"]["indexKeyFingerprint"])


def add_publisher(official, public_key, key_id):
    document, _ = committed(official)
    raw = raw_public(public_key)
    document["overlapPublishers"].append({"keyId": key_id, "publicKey": encoded(raw),
                                          "fingerprint": sha256(raw).hexdigest()})
    save(official, document)


def sign_with(official, key_id):
    document, _ = committed(official)
    chosen = [publisher for publisher in document["overlapPublishers"] if publisher["keyId"] == key_id]
    if not chosen:
        raise SystemExit(f"{key_id} is not a committed overlap key; commit it with add-publisher first")
    document["overlapPublishers"] = [document["publisher"], *(publisher for publisher in document["overlapPublishers"]
                                                              if publisher["keyId"] != key_id)]
    document["publisher"] = chosen[0]
    save(official, document)


def remove_publisher(official, key_id):
    document, _ = committed(official)
    if document["publisher"]["keyId"] == key_id:
        raise SystemExit(f"{key_id} is the signing key; make another committed key the signing key first (sign-with)")
    remaining = [publisher for publisher in document["overlapPublishers"] if publisher["keyId"] != key_id]
    if len(remaining) == len(document["overlapPublishers"]):
        raise SystemExit(f"{key_id} is not a committed publisher key")
    document["overlapPublishers"] = remaining
    save(official, document)


def revoke_publisher(official, key_id):
    remove_publisher(official, key_id)
    document, _ = committed(official)
    document["revokedPublishers"].append(key_id)
    save(official, document)


def index_key(official, key, key_id):
    document, _ = committed(official)
    new = sha256(raw_public(key)).hexdigest()
    if new == document["source"]["indexKeyFingerprint"] or key_id == document["source"]["indexKeyId"]:
        raise SystemExit("A new index key needs a new key and a new key ID")
    if not KEY_ID.fullmatch(key_id):
        raise SystemExit(f"invalid key ID {key_id}")
    document["source"].update(indexKeyId=key_id, indexKeyFingerprint=new)
    save(official, document)


def previous(official, suite, index):
    document, _ = committed(official)
    suite, index = Path(suite).read_bytes(), Path(index).read_bytes()
    if json.loads(suite).get("channel") != document["channel"]:
        raise SystemExit("That suite.json is not a release of this channel")
    if json.loads(index).get("source", {}).get("name") != document["source"]["name"]:
        raise SystemExit("That index.json is not an index of this channel")
    document["previousSuite"], document["previousIndex"] = ("sha256:" + sha256(data).hexdigest() for data in (suite, index))
    save(official, document)


def select(official, first, second):
    """Prints which of the two publisher secret files holds the committed signing key; an empty file is an unset
    secret. During a rotation the new key waits in the second secret until the commit makes it the signing key."""
    _, raw = committed(official)
    matching = [path for path in (first, second) if Path(path).stat().st_size and raw_public(path) == raw]
    if len(matching) != 1:
        raise SystemExit("No release publisher secret holds the signing key committed in official-release.json")
    print(matching[0])


COMMANDS = {"fill": (fill, 3), "check": (check, 3), "check-index": (check_index, 2), "pem": (pem, 1), "trust": (trust, 1),
            "fingerprint": (fingerprint, 1), "add-publisher": (add_publisher, 3), "sign-with": (sign_with, 2),
            "remove-publisher": (remove_publisher, 2), "revoke-publisher": (revoke_publisher, 2),
            "index-key": (index_key, 3), "select": (select, 3), "previous": (previous, 3)}
if len(sys.argv) < 2 or sys.argv[1] not in COMMANDS or len(sys.argv) - 2 != COMMANDS[sys.argv[1]][1]:
    raise SystemExit(__doc__)
COMMANDS[sys.argv[1]][0](*sys.argv[2:])
