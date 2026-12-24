"""Structural settings v1 fixtures and checks against the shared SDK results."""
from jsonschema import Draft202012Validator


def check_settings(api, vectors):
    paths = api["paths"]
    assert api["security"] == [{"workloadDelegation": []}]
    assert set(paths) == {"/settings/" + name for name in
                          ("server", "organization", "personal", "effective", "diagnosis/{member}")}
    for path, operations in paths.items():
        writable = path.endswith(("/server", "/organization", "/personal"))
        assert set(operations) == ({"get", "put"} if writable else {"get"})
        for operation in operations.values():
            assert "security" not in operation
            assert "403" in operation["responses"]
        if writable:
            assert "409" in operations["put"]["responses"]
            body = operations["put"]["requestBody"]
            assert body["required"] and body["content"]["application/json"]["schema"]["$ref"].endswith("/Write")

    def validator(name):
        schema = {"components": api["components"], "$ref": "#/components/schemas/" + name}
        Draft202012Validator.check_schema(api["components"]["schemas"][name])
        return Draft202012Validator(schema, format_checker=Draft202012Validator.FORMAT_CHECKER)

    schemas = {name: validator(name) for name in api["components"]["schemas"]}
    read_org = paths["/settings/organization"]["get"]
    assert read_org["parameters"][0]["name"] == "X-FP-Include-Inherited"
    assert not read_org["parameters"][0]["required"]
    assert read_org["responses"]["200"]["content"]["application/json"]["schema"]["$ref"].endswith("/OrganizationSnapshot")
    setting = "org.example.editor.view"
    snapshot = {"revision": 0, "values": {}}
    schemas["OrganizationSnapshot"].validate(snapshot)
    for fields in ({}, {setting: {"value": False, "locked": True}}, {setting: {"max": 0}}, {setting: ["one"]}):
        result = {**snapshot, "inherited": fields}
        schemas["OrganizationSnapshot"].validate(result)
        assert not schemas["Snapshot"].is_valid(result)
    for fields in (None, {"revision": 1}, {setting: {"byResource": {"item": 7}}}, {setting: None}):
        assert not schemas["OrganizationSnapshot"].is_valid({**snapshot, "inherited": fields})
    assert not schemas["OrganizationSnapshot"].is_valid({**snapshot, "organization": "another"})
    request = {"revision": 0, "requestId": "aa407862-651b-463d-8c20-99b6908e124a"}
    for value in (False, 0, "", None, {"value": False, "locked": True}, {"min": 1}, ["a"] * 10000):
        schemas["Write"].validate(dict(request, values={setting: value}))
    write = dict(request, values={setting: "month"})
    for invalid in (dict(write, actor="other"), dict(write, organization="foreign"),
                    dict(write, revision=-1), dict(write, requestId="bad"), dict(write, values={}),
                    dict(write, values={setting: ["a"] * 10001}), dict(write, values={setting: {"locked": True}})):
        assert not schemas["Write"].is_valid(invalid)
    # Personal numeric choices under shared bounds, and an ordered list of application record IDs.
    values = {"byResource": {"a": 0, "b": 30}}
    schemas["Snapshot"].validate({"revision": 2, "values": {setting: values}})
    schemas["Write"].validate(dict(request, values={setting: {"byResource": {"a": None, "b": 20}}}))
    records = {"byResource": {"a": ["rule2", "rule1"], "b": []}}
    schemas["Write"].validate(dict(request, values={setting: records}))
    resolved = {"byResource": {"a": {"min": None, "max": 7, "minSource": None,
                                      "maxSource": "server", "value": 7}}}
    schemas["Effective"].validate({"values": {setting: resolved}})
    schemas["Diagnosis"].validate({"values": {setting: resolved}})
    assert not schemas["Snapshot"].is_valid({"revision": 2, "values": {setting: {"byResource": {"a": None}}}})
    for case, entries in enumerate(({}, {"": 0}, {" ": 0}, {"a\n": 0}, {"a" * 257: 0},
                    {"a": {"byResource": {"b": 1}}}, {"a": {"min": 1}}, {"a": {"value": 1, "locked": True}},
                    {"a": [{"name": "inline content"}]}, {"a": ["id"] * 10001},
                    {str(n): 0 for n in range(10001)})):
        assert not schemas["Write"].is_valid(dict(request, values={setting: {"byResource": entries}})), case
    for key in ("actor", "organization", "owner", "resourceType"):
        assert not schemas["Write"].is_valid(dict(request, values={setting: {**values, key: "foreign"}}))
    for nested in (resolved, {"private": True, "set": True}):
        assert not schemas["Diagnosis"].is_valid({"values": {setting: {"byResource": {"a": nested}}}})
    print("PASS resource choices, record references, individual clears, inherited limits and scope boundaries")
    for cases in vectors.values():
        for case in cases:
            if case.get("error"):
                # Invalid stored ranges never produce an effective result.
                assert not schemas["Resolved"].is_valid(case["levels"])
                continue
            response = {"values": {setting: case["expected"]}}
            schemas["Effective"].validate(response)
            schemas["Diagnosis"].validate(response)
    for present in (True, False):
        marker = {"private": True, "set": present}
        schemas["Diagnosis"].validate({"values": {setting: marker}})
        assert not schemas["Diagnosis"].is_valid({"values": {setting: {**marker, **records}}})
        for key in ("value", "source", "entries", "count", "byResource"):
            assert not schemas["Diagnosis"].is_valid({"values": {setting: dict(marker, **{key: "hidden"})}})
    schemas["Conflict"].validate({"code": "LIMIT_CONFLICT", "min": None, "max": 7})
    schemas["Conflict"].validate({"code": "LIMIT_CONFIRMATION_REQUIRED", "confirmation": "test",
                                  "organizations": ["first"]})
    print("PASS settings v1 route scopes, payload boundaries, diagnostic markers and SDK result shapes")
