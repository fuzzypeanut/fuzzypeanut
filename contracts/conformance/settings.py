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
    setting = "org.example.editor.view"
    request = {"revision": 0, "requestId": "aa407862-651b-463d-8c20-99b6908e124a"}
    for value in (False, 0, "", None, {"value": False, "locked": True}, {"min": 1}, ["a"] * 10000):
        schemas["Write"].validate(dict(request, values={setting: value}))
    write = dict(request, values={setting: "month"})
    for invalid in (dict(write, actor="other"), dict(write, organization="foreign"),
                    dict(write, revision=-1), dict(write, requestId="bad"), dict(write, values={}),
                    dict(write, values={setting: ["a"] * 10001}), dict(write, values={setting: {"locked": True}})):
        assert not schemas["Write"].is_valid(invalid)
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
        for key in ("value", "source", "entries", "count"):
            assert not schemas["Diagnosis"].is_valid({"values": {setting: dict(marker, **{key: "hidden"})}})
    schemas["Conflict"].validate({"code": "LIMIT_CONFLICT", "min": None, "max": 7})
    schemas["Conflict"].validate({"code": "LIMIT_CONFIRMATION_REQUIRED", "confirmation": "test",
                                  "organizations": ["first"]})
    print("PASS settings v1 route scopes, payload boundaries, diagnostic markers and SDK result shapes")
