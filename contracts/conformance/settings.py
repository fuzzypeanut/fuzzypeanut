"""Structural settings v1 fixtures and checks against the shared SDK results."""
from jsonschema import Draft202012Validator


def check_settings(api, vectors):
    paths = api["paths"]
    assert api["security"] == [{"workloadDelegation": []}]
    assert set(paths) == {"/settings/" + name for name in
                          ("server", "organization", "personal", "effective", "diagnosis/{member}",
                           "diagnosis/{member}/test/{setting}")}
    for path, operations in paths.items():
        writable = path.endswith(("/server", "/organization", "/personal"))
        assert set(operations) == ({"get", "put"} if writable else {"post"} if "/test/" in path else {"get"})
        for operation in operations.values():
            assert "security" not in operation
            assert "403" in operation["responses"]
        if writable:
            assert "409" in operations["put"]["responses"]
            body = operations["put"]["requestBody"]
            personal = path == "/settings/personal"
            write = "PersonalWrite" if personal else "Write"
            snapshot = "PersonalSnapshot" if personal else "Snapshot"
            assert body["required"] and body["content"]["application/json"]["schema"]["$ref"] == "#/components/schemas/" + write
            for method, operation in operations.items():
                success = operation["responses"]["200"]["content"]["application/json"]["schema"]
                expected = "OrganizationSnapshot" if path == "/settings/organization" and method == "get" else snapshot
                assert success["$ref"] == "#/components/schemas/" + expected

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
    assert read_org["parameters"][1]["name"] == "X-FP-Include-Shared-Books"
    assert not read_org["parameters"][1]["required"]
    for count in (0, 1, 9007199254740991):
        summary = dict(snapshot, existingSharedBooks=count)
        schemas["OrganizationSnapshot"].validate(summary)
        assert not schemas["Snapshot"].is_valid(summary)
    for invalid in (None, -1, 0.5, "0", True, 9007199254740992, ["book"], {"name": "book"}):
        assert not schemas["OrganizationSnapshot"].is_valid(dict(snapshot, existingSharedBooks=invalid))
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
    for value in (False, 0, "", [], {"value": False}, {"value": 0, "locked": False}, {"byResource": {"a": 0}}):
        schemas["PersonalWrite"].validate(dict(request, values={setting: value}))
        schemas["PersonalSnapshot"].validate({"revision": 1, "values": {setting: value}})
    for value in (None, {"byResource": {"a": None}}):
        schemas["PersonalWrite"].validate(dict(request, values={setting: value}))
        assert not schemas["PersonalSnapshot"].is_valid({"revision": 1, "values": {setting: value}})
    for value in ({"value": False, "locked": True}, {"min": 0}, {"max": 14}, {"min": 0, "max": 14}):
        snapshot = {"revision": 1, "values": {setting: value}}
        change = dict(request, values={setting: value})
        schemas["Snapshot"].validate(snapshot)
        schemas["Write"].validate(change)
        assert not schemas["PersonalSnapshot"].is_valid(snapshot)
        assert not schemas["PersonalWrite"].is_valid(change)
    for name in ("Effective", "Diagnosis"):
        for source in ("server", "organization", "personal"):
            result = {"value": "Grid", "source": source, "locked": True}
            for value in (result, {"byResource": {"a": result}}):
                assert schemas[name].is_valid({"values": {setting: value}}) == (source != "personal")
    print("PASS personal routes exclude managed bounds and locks while preserving choices and clears")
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
    bounded = dict(value=14, min=1, max=14, minSource="server", maxSource="organization")
    for kind in ("Effective", "Diagnosis"):
        schemas[kind].validate({"values": {setting: bounded}})
        for level in ("server", "organization", "personal", None):
            result = dict(bounded, valueSource=level)
            schemas[kind].validate({"values": {setting: result}})
            assert not schemas["Write"].is_valid(dict(request, values={setting: result}))
        for invalid in (False, 0, "other", {}, ["server"]):
            assert not schemas[kind].is_valid({"values": {setting: dict(bounded, valueSource=invalid)}})
        for value in (False, 0, "Day", []):
            default = dict(value=value, source=None)
            schemas[kind].validate({"values": {setting: default}})
            schemas[kind].validate({"values": {setting: dict(default, locked=False)}})
            assert not schemas[kind].is_valid({"values": {setting: dict(default, locked=True)}})
            assert not schemas[kind].is_valid({"values": {setting: {"value": value}}})
            assert not schemas["Write"].is_valid(dict(request, values={setting: default}))
    print("PASS built-in defaults are distinct from a missing source or an explicit choice and cannot be locked")
    for present in (True, False):
        marker = {"private": True, "set": present}
        schemas["Diagnosis"].validate({"values": {setting: marker}})
        assert not schemas["Diagnosis"].is_valid({"values": {setting: {**marker, **records}}})
        for key in ("value", "source", "entries", "count", "byResource"):
            assert not schemas["Diagnosis"].is_valid({"values": {setting: dict(marker, **{key: "hidden"})}})
    schemas["TestInput"].validate({"inputs": {"sender": "a@example.test", "sender-name": "A"}})
    for invalid in ({}, {"inputs": {}}, {"inputs": {"sender": ""}}, {"inputs": {"sender": 1}}, {"inputs": {"Sender": "a"}},
                    {"inputs": {"sender": "a" * 1001}}, {"inputs": {"sender": "a"}, "member": "other"}):
        assert not schemas["TestInput"].is_valid(invalid)
    detail = {"text": "example.test", "source": "personal", "since": "2026-12-24T10:00:00Z"}
    for details in ([], [{"text": "Rules were not checked."}], [detail] * 100):
        schemas["TestAnswer"].validate({"result": "Blocked by Personal settings.", "details": details})
    for invalid in ({"result": "", "details": []}, {"result": "Blocked."}, {"result": "Blocked.", "details": [detail] * 101},
                    {"result": "Blocked.", "details": [{**detail, "source": "other"}]},
                    {"result": "Blocked.", "details": [{**detail, "since": "yesterday"}]},
                    {"result": "Blocked.", "details": [{**detail, "message": "hidden"}]},
                    {"result": "Blocked.", "details": [], "subject": "hidden"}):
        assert not schemas["TestAnswer"].is_valid(invalid)
    print("PASS a diagnostic test takes named text inputs and returns a bounded plain-text answer")
    schemas["Conflict"].validate({"code": "LIMIT_CONFLICT", "min": None, "max": 7})
    schemas["Conflict"].validate({"code": "LIMIT_CONFIRMATION_REQUIRED", "confirmation": "test",
                                  "organizations": ["first"]})
    deletion = {"code": "DELETION_CONFIRMATION_REQUIRED", "confirmation": "token", "members": 2, "items": 0, "graceDays": 7}
    def response(level):
        body = paths["/settings/" + level]["put"]["responses"]["409"]["content"]["application/json"]
        return Draft202012Validator({"components": api["components"], **body["schema"]})

    stale = {"code": "STALE_CONFIRMATION"}
    for level in ("organization", "server"):
        response(level).validate(stale)
        response(level).validate(deletion)
        assert not response(level).is_valid({**stale, "confirmation": "old"})
    assert not response("organization").is_valid({**deletion, "organizations": ["foreign"]})
    assert not response("personal").is_valid(deletion)
    assert not response("personal").is_valid(stale)
    response("personal").validate({"code": "STALE_REVISION"})
    schemas["Conflict"].validate(deletion)
    schemas["Conflict"].validate({**deletion, "organizations": ["first"]})
    for key in deletion:
        assert not schemas["Conflict"].is_valid({k: v for k, v in deletion.items() if k != key})
    for invalid in ({"confirmation": ""}, {"members": -1}, {"items": 0.5}, {"items": 2**53}, {"graceDays": 0},
                    {"names": ["hidden"]}, {"organizations": []}, {"organizations": ["duplicate", "duplicate"]}):
        assert not schemas["Conflict"].is_valid({**deletion, **invalid})
    print("PASS settings v1 route scopes, payload boundaries, diagnostic markers, deletion counts and SDK result shapes")
