#!/usr/bin/env bash
# Build a throwaway signed Contacts manifest from the current sources, validate it against the platform schema and
# check that Contacts provides recipient lookup and CardDAV through its personal route.
set -euo pipefail
python=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
dist=${FP_TEST_DIST:-$PWD/components/contacts-starter/dist}
docker run --rm --network bridge -v "$PWD/components/contacts-starter:/contacts:ro" -v "$PWD/contracts:/contracts:ro" \
    -v "$dist:/dist:ro" "$python" sh -ec '
    pip install -q --disable-pip-version-check --no-cache-dir --require-hashes -r /contracts/conformance/requirements.lock >/dev/null
    work=$(mktemp -d); mkdir -p "$work/operator" "$work/ca" "$work/packages"
    openssl genpkey -algorithm ED25519 -out "$work/ca/calendar-publisher.key"
    public=$(openssl pkey -in "$work/ca/calendar-publisher.key" -pubout -outform DER | tail -c 32 | base64 | tr "+/" "-_" | tr -d "=")
    printf "{\"org.fuzzypeanut.fixture-key\":{\"publisher\":\"org.fuzzypeanut\",\"namespace\":\"org.fuzzypeanut\",\"status\":\"active\",\"public_key\":\"%s\"}}" "$public" > "$work/trust.json"
    printf "fixture-oci-manifest" > "$work/image"; digest=$(sha256sum "$work/image" | cut -d" " -f1); cp "$work/image" "$work/packages/$digest"
    python -B /contacts/package.py "$work" "localhost/fuzzypeanut-contacts@sha256:$digest" /dist/main.js "$work/trust.json"
    python -B - "$work/operator/contacts-manifest.json" <<PY
import json, sys
from jsonschema import Draft202012Validator
schema = json.load(open("/contracts/plugin-manifest.schema.json"))
manifest = json.load(open(sys.argv[1]))
errors = sorted(Draft202012Validator(schema, format_checker=Draft202012Validator.FORMAT_CHECKER).iter_errors(manifest), key=lambda e: e.path)
for error in errors: print("SCHEMA", list(error.path), error.message[:200])
assert not errors
assert manifest["publisher"] == "org.fuzzypeanut" and manifest["id"].startswith("org.fuzzypeanut.") \
    and "org.example" not in json.dumps(manifest), (manifest["publisher"], manifest["id"])  # PRD 0040 R-12
print("PASS signed Contacts manifest validates against the platform manifest schema")
assert manifest["dependencies"] == [], manifest["dependencies"]
route = manifest["registrations"]["routes"][0]
provided = {c["id"]: c for c in manifest["capabilities"]["provided"]}
assert set(provided) == {manifest["id"] + ".lookup", manifest["id"] + ".carddav"}, provided
carddav = provided[manifest["id"] + ".carddav"]
assert carddav["version"] == "1.0.0" and carddav["route"] == route["id"] and carddav["contract"] == route["contract"], carddav
print("PASS Contacts provides recipient lookup and CardDAV through its personal route and depends on nothing")
# PRD 0042: Contacts owns the contact-actions point and contributes nothing, so it carries no Calendar or Mail code.
points = manifest["registrations"]["extensionPoints"]
assert [(p["id"], p["version"], p["contract"]["path"]) for p in points] == \
    [(manifest["id"] + ".contact-actions", "1.0.0", "/contact-actions.schema.json")], points
contract = json.load(open("/contacts/contact-actions.schema.json"))
assert sorted(contract["properties"]) == ["displayName", "email", "id"] and contract["additionalProperties"] is False
assert not manifest["registrations"].get("contributions"), manifest["registrations"]
print("PASS Contacts declares contact-actions 1.0.0 with its signed contract and contributes no action")
PY'
