"""Generate workload authorization clients and shared foundation wire models."""
import argparse
import json
from pathlib import Path
import re


ROOT = Path(__file__).resolve().parents[2]
SPEC = ROOT / "contracts/authorization/v1.openapi.json"
spec = json.loads(SPEC.read_text())
foundation = json.loads((ROOT / "contracts/foundation/v1.schema.json").read_text())
schemas = spec["components"]["schemas"]
# Foundation references keep their established order; inline contract schemas follow them.
shared = {name: schema for name, schema in schemas.items() if "$ref" in schema}
definitions = {name: foundation["$defs"][reference["$ref"].split("/")[-1]] for name, reference in shared.items()}
resource_types = {reference["$ref"].split("/")[-1]: name for name, reference in shared.items()}
definitions["CapabilityStatus"] = foundation["$defs"]["capabilityStatus"]
definitions["EventEnvelope"] = foundation["$defs"]["event"]
definitions.update((name, schema) for name, schema in schemas.items() if "$ref" not in schema)
assert all(schema["type"] == "object" for schema in definitions.values())


def enum_name(field):
    return "CapabilityAvailability" if field == "availability" else field.title()


operations = {}
for operation_path, methods in spec["paths"].items():
    for operation_method, operation in methods.items():
        assert operation_path.startswith("/api/v1/") and operation_method in {"get", "post", "put", "delete"}
        assert operation["security"] == [{"delegation": []}]
        operations[operation["operationId"]] = operation_path, operation_method
# Only checkAuthorization has a generated client call; other operations contribute wire models.
path, method = operations["checkAuthorization"]


def model_type(name, field, language):
    if "$ref" in field:
        reference = field["$ref"]
        if reference.startswith("#/components/schemas/"):
            return reference.split("/")[-1]
        return resource_types[reference.split("/")[-1]]
    if field.get("type") == "array":
        item = model_type(name, field["items"], language)
        return {"ts": f"{item}[]", "py": f"list[{item}]", "rs": f"Vec<{item}>"}[language]
    if "enum" in field:
        if name == "availability":
            return enum_name(name)
        strings = [json.dumps(value) for value in field["enum"]]
        return " | ".join(strings) if language == "ts" else (
            f"Literal[{', '.join(strings)}]" if language == "py" else enum_name(name)
        )
    return {"string": ("string", "str", "String"), "integer": ("number", "int", "u64"),
            "object": ("Record<string, unknown>", "dict[str, object]", "serde_json::Map<String, serde_json::Value>")}[field["type"]][
        ("ts", "py", "rs").index(language)
    ]


def rust_name(name):
    return "resource_type" if name == "type" else re.sub(r"([A-Z])", r"_\1", name).lower()


def models(language):
    for name, schema in definitions.items():
        required = set(schema["required"])
        fields = list(schema["properties"].items())
        if name == "CapabilityStatus":
            values = schema["properties"]["availability"]["enum"]
            if language == "ts":
                yield "export type CapabilityAvailability = " + " | ".join(map(json.dumps, values))
            elif language == "py":
                options = "\n".join(f"    {value.upper()} = {json.dumps(value)}" for value in values)
                yield f"class CapabilityAvailability(StrEnum):\n{options}"
        if language == "ts":
            body = "\n".join(f"  {key}{'' if key in required else '?'}: {model_type(key, field, language)}"
                             for key, field in fields)
            yield f"export interface {name} {{\n{body}\n}}"
        elif language == "py":
            fields.sort(key=lambda item: item[0] not in required)
            body = "\n".join(f"    {key}: {model_type(key, field, language)}"
                             + ("" if key in required else " | None = None") for key, field in fields)
            if name == "EventEnvelope":
                body += "\n\n    def to_wire(self) -> dict[str, object]:\n        return {key:value for key,value in asdict(self).items() if value is not None}"
            yield f"@dataclass(frozen=True)\nclass {name}:\n{body}"
        else:
            for key, field in fields:
                if "enum" in field:
                    options = "\n".join(f"    {value.title()}," for value in field["enum"])
                    yield ('#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]\n'
                           '#[serde(rename_all = "lowercase")]\n'
                           f"pub enum {enum_name(key)} {{\n{options}\n}}")
            lines = []
            for key, field in fields:
                field_type = model_type(key, field, language)
                if key == "type":
                    lines.append('    #[serde(rename = "type")]')
                if key not in required:
                    lines.append('    #[serde(skip_serializing_if = "Option::is_none")]')
                    field_type = f"Option<{field_type}>"
                rust_field = "event_type" if name=="EventEnvelope" and key=="type" else rust_name(key)
                lines.append(f"    pub {rust_field}: {field_type},")
            body = "\n".join(lines)
            yield ('#[derive(Clone, Debug, Serialize, Deserialize)]\n#[serde(rename_all = "camelCase")]\n'
                   f"pub struct {name} {{\n{body}\n}}")


def emit(language, imports, body):
    comment = "#" if language == "py" else "//"
    return f"{comment} Generated by contracts/conformance/generate_authorization.py.\n{imports}\n\n" + (
        "\n\n".join(models(language)) + "\n\n" + body.strip() + "\n"
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    outputs = {
        "components/sdk-typescript/src/authorization.ts": emit("ts", "", f"""
/** The transport supplies a scoped proof using the caller's workload identity. */
export interface WorkloadTransport {{
  (path: string, options: {{method: string; body: string}}): Promise<unknown>
}}

export async function checkAuthorization(send: WorkloadTransport, check: AuthorizationCheck): Promise<AuthorizationDecision> {{
  const result = await send({json.dumps(path)}, {{method: {json.dumps(method.upper())}, body: JSON.stringify(check)}})
  if (!result || typeof result !== 'object') throw new TypeError('Invalid authorization decision')
  const {{decision, policyRevision, validUntil}} = result as Partial<AuthorizationDecision>
  if ((decision !== 'allow' && decision !== 'deny') || typeof policyRevision !== 'number' ||
      !Number.isSafeInteger(policyRevision) || policyRevision < 1 || typeof validUntil !== 'string') {{
    throw new TypeError('Invalid authorization decision')
  }}
  return {{decision, policyRevision, validUntil}}
}}
"""),
        "components/sdk-python/fuzzypeanut_sdk/authorization.py": emit("py",
            "from dataclasses import asdict, dataclass\nfrom enum import StrEnum\nfrom typing import Literal", f"""
def check_authorization(send, check: AuthorizationCheck) -> AuthorizationDecision:
    result = send({path!r}, method={method.upper()!r}, body=asdict(check))
    if (not isinstance(result, dict) or result.get("decision") not in ("allow", "deny")
            or type(result.get("policyRevision")) is not int
            or not 1 <= result["policyRevision"] <= 9007199254740991
            or not isinstance(result.get("validUntil"), str)):
        raise ValueError("Invalid authorization decision")
    return AuthorizationDecision(result["decision"], result["policyRevision"], result["validUntil"])
"""),
        "components/sdk-rust/src/authorization.rs": emit("rs",
            "use super::{Client, Error};\nuse reqwest::Method;\nuse serde::{Deserialize, Serialize};", f"""
impl Client {{
    pub async fn check_authorization(&self, check: &AuthorizationCheck, proof: &str)
        -> Result<AuthorizationDecision, Error>
    {{
        let payload = serde_json::to_value(check).map_err(|_| Error::InvalidDecision)?;
        let decision: AuthorizationDecision = self.request(Method::{method.upper()}, {json.dumps(path)}, proof, Some(&payload), None).await?;
        if !(1..=9_007_199_254_740_991).contains(&decision.policy_revision) {{
            return Err(Error::InvalidDecision);
        }}
        Ok(decision)
    }}
}}
"""),
    }
    for name, data in outputs.items():
        target = ROOT / name
        if args.check:
            if not target.exists() or target.read_text() != data:
                raise SystemExit(f"Generated authorization client differs: {name}")
        else:
            target.write_text(data)


if __name__ == "__main__":
    main()
