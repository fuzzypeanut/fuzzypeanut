"""Check structural contracts and the inputs to registry semantic tests."""
import copy
import json
from pathlib import Path

from jsonschema import Draft202012Validator

ROOT = Path(__file__).resolve().parents[1]


def read(path):
    return json.loads((ROOT / path).read_text(encoding="utf-8"))


def validator(path):
    schema = read(path)
    Draft202012Validator.check_schema(schema)
    print(f"PASS meta-schema {path}")
    return Draft202012Validator(schema, format_checker=Draft202012Validator.FORMAT_CHECKER)


def mutate(base, operations):
    """Apply the fixture subset of JSON Patch to a fresh copy."""
    document = copy.deepcopy(base)
    for operation, pointer, *values in operations:
        *parents, key = pointer.removeprefix("/").split("/")
        container = document
        for part in parents:
            container = container[int(part)] if isinstance(container, list) else container[part]
        if key == "-" and isinstance(container, list) and operation == "add":
            container.append(values[0])
            continue
        if isinstance(container, list):
            key = int(key)
        match operation:
            case "remove":
                del container[key]
            case "replace":
                container[key]
                container[key] = values[0]
            case "add":
                if isinstance(container, list):
                    container.insert(key, values[0])
                else:
                    container[key] = values[0]
            case _:
                raise ValueError(operation)
    return document


def main():
    from settings import check_settings
    check_settings(read("settings/v1.openapi.json"), read("settings/combining-v1.json"))
    manifest = validator("plugin-manifest.schema.json")
    examples = {}
    for name in ("application", "connector", "ui-extension"):
        examples[name] = read(f"fixtures/{name}.json")
        manifest.validate(examples[name])
        print(f"PASS accepted {name}")

    negatives = read("fixtures/structural-negative.json")
    for case in negatives:
        candidate = mutate(examples[case["base"]], case["patch"])
        errors = {"/" + "/".join(map(str, e.absolute_path)) if e.absolute_path else ""
                  for e in manifest.iter_errors(candidate)}
        if errors != {case["errorPath"]}:
            raise ValueError(f'{case["id"]}: expected only {case["errorPath"]!r}, got {errors}')
        print(f'PASS rejected {case["id"]}')

    vectors = read("fixtures/registry-vectors.json")["cases"]
    for case in vectors:
        manifest.validate(mutate(examples[case["base"]], case["patch"]))
    print(f"PASS structural eligibility of {len(vectors)} registry vectors")

    core = read("settings/core-appearance-v1.json")
    if len({entry["id"] for entry in core.values()}) != len(core):
        raise ValueError("duplicate core setting ID")
    # Identity limits an existing list of providers by intersection. The
    # application settings API continues to accept only numeric limits.
    sign_in = core.pop("signIn")
    manifest.validate(dict(examples["application"], settings=list(core.values())))
    properties = manifest.schema["$defs"]["setting"]["properties"]
    for field in ("title", "description"):
        Draft202012Validator(properties[field]).validate(sign_in[field])
    if {k: v for k, v in sign_in.items() if k not in ("title", "description")} != {
        "id": "fp.identity.sign-in.providers", "type": "list", "rule": "limit",
        "levels": ["server", "organization"],
    }:
        raise ValueError("invalid Identity sign-in declaration")
    if manifest.is_valid(dict(examples["application"], settings=[sign_in])):
        raise ValueError("application manifest accepted a nonnumeric limit")
    print(f"PASS {len(core) + 1} core appearance, profile and sign-in declarations")

    settings = read("fixtures/settings-declarations.json")
    application = dict(examples["application"], settings=settings)
    manifest.validate(application)
    manifest.validate(dict(application, settings=[]))
    invalid_settings = [
        [["remove", f"/settings/0/{field}"]]
        for field in ("id", "title", "description", "levels", "type", "rule")
    ] + [
        [["remove", "/settings/3/choices"]],
        [["add", "/settings/4/choices", ["yes"]]],
        [["add", "/settings/4/rule", "override"]],
        [["add", "/settings/4/value", True]],
        [["replace", "/settings/0/levels", []]],
        [["replace", "/settings/0/levels", ["server", "server"]]],
        [["replace", "/settings/0/levels", ["group"]]],
        [["replace", "/settings/0/title", "   "]],
        [["replace", "/settings/1/type", "text"]],
        [["replace", "/settings/2/type", "boolean"]],
        [["replace", "/settings/3/choices", []]],
        [["replace", "/settings/3/private", "false"]],
        [["replace", "/settings/5/referenceType", ""]],
        [["replace", "/settings/5/type", "boolean"]],
        [["replace", "/settings/6/levels", ["organization"]]],
        [["replace", "/settings/6/levels", ["organization", "personal"]], ["add", "/settings/6/rule", "merge"]],
        [["replace", "/settings/7/perResource", "not a type"]],
        [["replace", "/settings/8/levels", ["server", "organization"]]],
        [["replace", "/settings/8/rule", "override"]],
        [["add", "/settings/8/referenceType", "org.fuzzypeanut.calendar.item"]],
        [["replace", "/settings/9/readOnly", "true"]],
        [["replace", "/settings/9/readOnly", False]],
        [["replace", "/settings/9/type", "text"]],
        [["replace", "/settings/9/levels", ["organization"]]],
        [["add", "/settings/9/private", True]],
        [["add", "/settings/9/perResource", "org.fuzzypeanut.calendar.collection"]],
        [["add", "/settings/9/rule", "limit"]],
        [["add", "/settings/9/value", 123]],
        [["remove", "/settings/10/editor"]],
        [["remove", "/settings/10/private"]],
        [["remove", "/settings/10/perResource"]],
        [["replace", "/settings/10/levels", ["personal"]]],
        [["replace", "/settings/10/type", "list"]],
        [["add", "/settings/10/referenceType", "org.fuzzypeanut.calendar.item"]],
        [["replace", "/settings/11/editor", "unknown"]],
        [["replace", "/settings/11/private", False]],
        [["replace", "/settings/11/levels", ["server"]]],
        [["add", "/settings/11/perResource", "org.fuzzypeanut.calendar.item"]],
        [["remove", "/settings/11/referenceType"]],
        [["add", "/settings/2/private", True]],
        [["remove", "/settings/2/test/inputs"]],
        [["replace", "/settings/2/test/inputs", []]],
        [["replace", "/settings/2/test/title", " "]],
        [["add", "/settings/2/test/path", "/other"]],
        [["replace", "/settings/2/test/inputs/0/id", "Date"]],
        [["replace", "/settings/2/test/inputs/0/maxLength", 1001]],
        [["replace", "/settings/2/test/inputs/1/optional", "yes"]],
        [["replace", "/settings", None]],
    ]
    for patch in invalid_settings:
        if manifest.is_valid(mutate(application, patch)):
            raise ValueError(f"Accepted invalid settings declaration {patch}")
    print(f"PASS settings declarations and {len(invalid_settings)} structural rejections")

    provider = copy.deepcopy(examples["connector"])
    provider["category"] = "infrastructure-provider"
    provider["providerDeclarations"] = [read("fixtures/provider-declaration.json")]
    manifest.validate(provider)
    manifest.validate(mutate(provider, [["add", "/providerDeclarations/0/implements", "org.example.files.store"]]))
    for invalid in (
        mutate(provider, [["add", "/providerDeclarations/0/implements", "not a capability"]]),
        mutate(provider, [["remove", "/providerDeclarations"]]),
        mutate(provider, [["replace", "/providerDeclarations/0/migration", "stateful"]]),
        mutate(provider, [["replace", "/category", "application"]]),
    ):
        if manifest.is_valid(invalid):
            raise ValueError("Expected provider declaration rejection")
    print("PASS infrastructure-provider declaration and four structural rejections")

    ai_tool = copy.deepcopy(examples["application"])
    ai_tool["registrations"]["aiTools"] = [read("fixtures/ai-tool-declaration.json")]
    manifest.validate(ai_tool)
    ui_tool = copy.deepcopy(examples["ui-extension"])
    ui_tool["registrations"]["aiTools"] = ai_tool["registrations"]["aiTools"]
    for invalid in (
        ui_tool,
        mutate(ai_tool, [["remove", "/registrations/aiTools/0/inputSchema"]]),
        mutate(ai_tool, [["replace", "/registrations/aiTools/0/confirmation", "policy"]]),
        mutate(ai_tool, [["replace", "/registrations/aiTools/0/idempotency", "read-only"]]),
        mutate(ai_tool, [["replace", "/registrations/aiTools/0/audit", "optional"]]),
    ):
        if manifest.is_valid(invalid):
            raise ValueError("Expected AI tool declaration rejection")
    print("PASS AI tool declaration and five structural rejections")

    sources = validator("sources/v1.schema.json")
    vectors = read("fixtures/sources-vectors.json")
    if vectors["testOnly"] is not True or "TEST-ONLY" not in vectors["warning"]:
        raise ValueError("sources vectors must mark their keys as test-only")
    for case in vectors["cases"]:
        if "document" in case:
            # Schema-shaped refusals are INDEX_INVALID; every other case is structurally valid.
            if sources.is_valid(case["document"]) == (case["outcome"] == "INDEX_INVALID"):
                raise ValueError(f'sources {case["id"]}: unexpected schema result')
        elif "raw" in case:
            def unique(pairs):
                if len({key for key, _ in pairs}) != len(pairs):
                    raise ValueError("duplicate member")
                return dict(pairs)
            try:
                json.loads(case["raw"], object_pairs_hook=unique)
            except ValueError:
                pass
            else:
                raise ValueError(f'sources {case["id"]}: raw bytes must hold a duplicate member')
        print(f'PASS sources {case["id"]}')

    foundation = validator("foundation/v1.schema.json")
    for case in read("fixtures/foundation.json"):
        envelope = {"kind": case["kind"], "payload": case["payload"]}
        if foundation.is_valid(envelope) != case["valid"]:
            raise ValueError(f'Unexpected result for {case["id"]}')
        print(f'PASS foundation {case["id"]}')
    for event in read("shell/sdk-fixtures.json")["eventEnvelopes"]:
        foundation.validate({"kind":"event","payload":event})
    print("PASS foundation SDK event envelopes")


if __name__ == "__main__":
    main()
