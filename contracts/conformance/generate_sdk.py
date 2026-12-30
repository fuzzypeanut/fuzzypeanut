"""Generate the Rust, Python and TypeScript SDK models and operation clients from the public contracts.

`--check` fails when any generated file differs from its committed copy or when an in-scope
operationId is not emitted by its target SDK. Requires PyYAML (generator-requirements.lock).
"""
import argparse
import json
import keyword
from pathlib import Path
import re

import yaml


ROOT = Path(__file__).resolve().parents[2]
GENERATOR = "contracts/conformance/generate_sdk.py"
FOUNDATION = json.loads((ROOT / "contracts/foundation/v1.schema.json").read_text())

# Each contract, the SDKs that emit it, and how its paths reach the platform origin: "absolute"
# paths are canonical /api/v1/ paths; "servers" paths join a discovered capability route prefix;
# "settings" joins each operation to
# the application's discovered settings path and requires the active organization.
CONTRACTS = {
    "authorization": {"spec": "contracts/authorization/v1.openapi.json", "sdks": ("rs", "py", "ts"),
                      "base": "absolute", "operations": 8},
    "office_resources": {"spec": "contracts/capabilities/office-resources.openapi.json", "sdks": ("rs", "py"),
                         "base": "servers", "operations": 11},
    "recipient_discovery": {"spec": "contracts/recipient-discovery/v1.openapi.json", "sdks": ("rs", "py"),
                            "base": "absolute", "operations": 0},
    "shell": {"spec": "contracts/shell/v1.openapi.yaml", "sdks": ("ts",), "base": "absolute", "operations": 91},
    "appearance": {"spec": "contracts/shell/appearance-v1.openapi.yaml", "sdks": ("ts",), "base": "absolute",
                   "operations": 9},
    "plugin_settings": {"spec": "contracts/settings/v1.openapi.json", "sdks": ("ts",),
                        "base": "settings", "operations": 9},
}
# TypeScript keeps only the established authorization client; Rust and Python cover every operation.
TS_AUTHORIZATION_OPERATIONS = ("checkAuthorization",)
# These are asked for with an application's own key, which a browser never holds.
TS_AUTHORIZATION_OMITTED = ("ApplicationAccessCheck", "ApplicationAccessDecision", "AccessHold", "AccessHolds",
                            "AccessHoldCheck", "CheckedAccessHold", "AccessHoldAnswer", "DataMarkQuestion", "DataMark")
PAGE_LIMIT = (1, 100)


def load(name):
    path = ROOT / CONTRACTS[name]["spec"]
    return yaml.safe_load(path.read_text()) if path.suffix == ".yaml" else json.loads(path.read_text())


def pascal(name):
    return name[0].upper() + name[1:]


def snake(name):
    return re.sub(r"([A-Z])", r"_\1", name).lower().replace("-", "_")


def camel(name):
    head, *rest = name.split("_")
    return head + "".join(part.title() for part in rest)


class Operation:
    """The subset of an OpenAPI operation the SDKs use."""

    def __init__(self, spec, path, method, item, operation):
        self.id = operation["operationId"]
        self.path, self.method = path, method.upper()
        components = spec.get("components", {}).get("parameters", {})
        parameters = []
        for parameter in item.get("parameters", []) + operation.get("parameters", []):
            if "$ref" in parameter:
                parameter = components[parameter["$ref"].split("/")[-1]]
            parameters.append(parameter)
        assert {p["in"] for p in parameters} <= {"header", "query", "path"}, self.id
        self.headers = [p for p in parameters if p["in"] == "header" and p["name"] != "Idempotency-Key"]
        self.query = [p for p in parameters if p["in"] == "query"]
        self.path_parameters = [p for p in parameters if p["in"] == "path"]
        self.idempotent = any(p["name"] == "Idempotency-Key" and p["in"] == "header" and p.get("required")
                              for p in parameters)
        self.body = self.body_type = None
        if "requestBody" in operation:
            assert operation["requestBody"].get("required"), self.id
            (self.body_type, content), = operation["requestBody"]["content"].items()
            self.body = content["schema"]
        self.response = self.response_type = None
        self.status = None
        for status, response in sorted(operation["responses"].items()):
            if status[0] in "23":
                self.status = status
                if response.get("content"):
                    (self.response_type, content), = response["content"].items()
                    self.response = content["schema"]
                break
        assert self.status, self.id

    @property
    def json_response(self):
        return self.response_type == "application/json"


def operations(spec):
    found = []
    for path, item in spec["paths"].items():
        for method, operation in item.items():
            if method in {"get", "post", "put", "delete", "patch"}:
                assert "operationId" in operation, f"{method} {path} has no operationId"
                found.append(Operation(spec, path, method, item, operation))
    return found


# ---------------------------------------------------------------------------------------------
# Workload models (Rust and Python)
# ---------------------------------------------------------------------------------------------

class Models:
    """Named object schemas of one contract module, in emission order."""

    def __init__(self, module, spec):
        self.module = module
        self.definitions = {}
        self.foundation = {}
        schemas = spec.get("components", {}).get("schemas", {})
        if module == "authorization":
            # Foundation references keep their established order; inline contract schemas follow.
            shared = {name: schema for name, schema in schemas.items() if "$ref" in schema}
            self.definitions = {name: FOUNDATION["$defs"][ref["$ref"].split("/")[-1]] for name, ref in shared.items()}
            self.foundation = {ref["$ref"].split("/")[-1]: name for name, ref in shared.items()}
            self.definitions["CapabilityStatus"] = FOUNDATION["$defs"]["capabilityStatus"]
            self.definitions["EventEnvelope"] = FOUNDATION["$defs"]["event"]
            self.definitions.update((name, schema) for name, schema in schemas.items() if "$ref" not in schema)
        else:
            self.definitions.update(schemas)

    def name(self, schema, fallback):
        """The model name of an operation body or response, registering inline objects."""
        if "$ref" in schema:
            return schema["$ref"].split("/")[-1]
        assert schema.get("type") == "object" and "properties" in schema, fallback
        self.definitions[fallback] = schema
        return fallback

    def enum_name(self, owner, field):
        if self.module == "authorization":
            if owner == "SettingsPermissionCheck" and field == "permission":
                return "SettingsPermission"
            return {"availability": "CapabilityAvailability", "state": "HoldState"}.get(field, field.title())
        return owner + pascal(field)


def nullable(field):
    kinds = field.get("type")
    if isinstance(kinds, list) and "null" in kinds:
        rest = [kind for kind in kinds if kind != "null"]
        assert len(rest) == 1
        return {**field, "type": rest[0]}, True
    return field, False


def reference(models, field):
    ref = field["$ref"]
    if ref.startswith("#/components/schemas/"):
        return ref.split("/")[-1]
    return models.foundation[ref.split("/")[-1]]


def rust_type(models, owner, key, field):
    field, _ = nullable(field)
    if "$ref" in field:
        return reference(models, field)
    if "enum" in field:
        return models.enum_name(owner, key)
    if "const" in field:
        return {bool: "bool", int: "u64", str: "String"}[type(field["const"])]
    kind = field["type"]
    if kind == "array":
        return f"Vec<{rust_type(models, owner, key, field['items'])}>"
    assert kind != "object" or "properties" not in field, f"nested inline object {owner}.{key}"
    return {"string": "String", "integer": "u64", "boolean": "bool", "number": "f64",
            "object": "serde_json::Map<String, serde_json::Value>"}[kind]


def rust_field(owner, key):
    if key == "type":
        return "event_type" if owner == "EventEnvelope" else "resource_type"
    name = snake(key)
    assert name not in {"ref", "self", "fn", "mod", "use", "match", "move", "box", "impl", "type"}, key
    return name


def rust_models(models):
    for name, schema in models.definitions.items():
        required = set(schema.get("required", []))
        fields = list(schema["properties"].items())
        for key, field in fields:
            field = field.get("items", field) if field.get("type") == "array" else field
            if "enum" in field:
                values = field["enum"]
                assert all(re.fullmatch(r"[a-z][a-z0-9]*", value) for value in values), values
                options = "\n".join(f"    {value.title()}," for value in values)
                yield ('#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]\n'
                       '#[serde(rename_all = "lowercase")]\n'
                       f"pub enum {models.enum_name(name, key)} {{\n{options}\n}}")
        lines = []
        for key, field in fields:
            field_type = rust_type(models, name, key, field)
            rust_name = rust_field(name, key)
            if camel(rust_name) != key:
                lines.append(f'    #[serde(rename = "{key}")]')
            if key not in required:
                lines.append('    #[serde(skip_serializing_if = "Option::is_none")]')
                field_type = f"Option<{field_type}>"
            elif nullable(field)[1]:
                field_type = f"Option<{field_type}>"
            lines.append(f"    pub {rust_name}: {field_type},")
        body = "\n".join(lines)
        yield ('#[derive(Clone, Debug, Serialize, Deserialize)]\n#[serde(rename_all = "camelCase")]\n'
               f"pub struct {name} {{\n{body}\n}}")


def python_field(key):
    return key + "_" if keyword.iskeyword(key) else key


def python_type(models, owner, key, field):
    field, null = nullable(field)
    if "$ref" in field:
        result = reference(models, field)
    elif "enum" in field:
        if models.module == "authorization" and key == "availability":
            result = "CapabilityAvailability"
        else:
            result = f"Literal[{', '.join(json.dumps(value) for value in field['enum'])}]"
    elif "const" in field:
        result = f"Literal[{field['const']!r}]"
    elif field["type"] == "array":
        result = f"list[{python_type(models, owner, key, field['items'])}]"
    else:
        assert field["type"] != "object" or "properties" not in field, f"nested inline object {owner}.{key}"
        result = {"string": "str", "integer": "int", "boolean": "bool", "number": "float",
                  "object": "dict[str, object]"}[field["type"]]
    return f"{result} | None" if null else result


def python_decoder(models, key, field):
    """A callable expression converting a wire value into the model type, raising ValueError."""
    field, null = nullable(field)
    if "$ref" in field:
        result = f"{reference(models, field)}.from_wire"
    elif "enum" in field:
        if models.module == "authorization" and key == "availability":
            result = "_wire.enum(CapabilityAvailability)"
        else:
            result = f"_wire.literal({tuple(field['enum'])!r})"
    elif "const" in field:
        result = f"_wire.literal(({field['const']!r},))"
    elif field["type"] == "array":
        result = f"_wire.array({python_decoder(models, key, field['items'])})"
    elif field["type"] == "integer":
        result = f"_wire.integer({field.get('minimum')!r}, {field.get('maximum')!r})"
    else:
        result = {"string": "_wire.string", "boolean": "_wire.boolean", "number": "_wire.number",
                  "object": "_wire.mapping"}[field["type"]]
    return f"_wire.nullable({result})" if null else result


def python_models(models):
    for name, schema in models.definitions.items():
        required = set(schema.get("required", []))
        fields = sorted(schema["properties"].items(), key=lambda item: item[0] not in required)
        if models.module == "authorization" and name == "CapabilityStatus":
            values = schema["properties"]["availability"]["enum"]
            options = "\n".join(f"    {value.upper()} = {json.dumps(value)}" for value in values)
            yield f"class CapabilityAvailability(StrEnum):\n{options}"
        body = "\n".join(f"    {python_field(key)}: {python_type(models, name, key, field)}"
                         + ("" if key in required else " | None = None") for key, field in fields)
        wire = {python_field(key): key for key, _ in fields if python_field(key) != key}
        optional = sorted(python_field(key) for key, _ in fields if key not in required)
        body += f"\n\n    _optional: ClassVar[frozenset[str]] = frozenset({optional!r})"
        if wire:
            body += f"\n    _wire_names: ClassVar[dict[str, str]] = {wire!r}"
        decoders = []
        for key, field in fields:
            decoder = python_decoder(models, key, field)
            if nullable(field)[1]:
                # Like serde's Option, an absent nullable field reads as null.
                decoders.append(f"            _wire.optional(value, {key!r}, {python_decoder(models, key, nullable(field)[0])}),")
            elif key in required:
                decoders.append(f"            {decoder}(_wire.field(value, {key!r})),")
            else:
                decoders.append(f"            _wire.optional(value, {key!r}, {decoder}),")
        body += ("\n\n    def to_wire(self) -> dict[str, object]:\n        return _wire.encode(self)"
                 "\n\n    @classmethod\n    def from_wire(cls, value: object) -> " + f'"{name}":'
                 + "\n        value = _wire.mapping(value)\n        return cls(\n" + "\n".join(decoders) + "\n        )")
        yield f"@dataclass(frozen=True)\nclass {name}:\n{body}"


# ---------------------------------------------------------------------------------------------
# Workload operations (Rust and Python)
# ---------------------------------------------------------------------------------------------

def workload_operation_models(models, found):
    names = {}
    for operation in found:
        request = models.name(operation.body, pascal(operation.id) + "Request") \
            if operation.body is not None and operation.body_type == "application/json" else None
        response = models.name(operation.response, pascal(operation.id) + "Response") \
            if operation.json_response else None
        names[operation.id] = request, response
    return names


def bounds(parameter):
    schema = parameter["schema"]
    if parameter["name"] == "limit":
        assert (schema.get("minimum"), schema.get("maximum")) == PAGE_LIMIT
    return schema.get("minimum"), schema.get("maximum")


def rust_operation(operation, names, contract):
    request, response = names[operation.id]
    arguments, checks, query = [], [], []
    assert not operation.path_parameters and not operation.headers, operation.id
    for parameter in operation.query:
        name, required = snake(parameter["name"]), parameter.get("required", False)
        integer = parameter["schema"]["type"] == "integer"
        base = "u64" if integer else "&str"
        arguments.append(f"{name}: {base if required else f'Option<{base}>'}")
        if parameter["name"] == "limit":
            bounds(parameter)
            assert not required, operation.id
            checks.append(f"        let {name} = page_limit({name})?;")
            value = f"{name}.map(|value| value.to_string())"
        elif integer:
            # u64 already enforces the only bound these parameters declare.
            assert bounds(parameter) in {(0, None), (None, None)}, operation.id
            value = f"Some({name}.to_string())" if required else f"{name}.map(|value| value.to_string())"
        else:
            value = f"Some({name}.to_owned())" if required else f"{name}.map(str::to_owned)"
        query.append(f'("{parameter["name"]}", {value})')
    if operation.idempotent:
        arguments.append("idempotency_key: &str")
        checks.append("        check_idempotency_key(idempotency_key)?;")
    body = "Body::None"
    if operation.body is not None:
        if operation.body_type == "application/json":
            arguments.append(f"body: &{request}")
            checks.append("        let body = serde_json::to_value(body).map_err(|_| Error::Argument(\"body\"))?;")
            body = "Body::Json(&body)"
        else:
            assert operation.body_type == "application/octet-stream", operation.id
            arguments.append("body: &[u8]")
            body = "Body::Bytes(body)"
    arguments.append("proof: &str")
    assert response, operation.id
    path = json.dumps(operation.path)
    target = f"self.path({path}, &[{', '.join(query)}])" if contract["base"] == "servers" else path
    key = "Some(idempotency_key)" if operation.idempotent else "None"
    lines = "\n".join(checks + [f"        let path = {target};",
                                f"        self.client.send(Method::{operation.method}, &path, proof, {body}, {key}).await"])
    return (f"    pub async fn {snake(operation.id)}(&self, {', '.join(arguments)})\n"
            f"        -> Result<{response}, Error>\n    {{\n{lines}\n    }}")


def python_operation(operation, names):
    request, response = names[operation.id]
    arguments, query = [], []
    for parameter in operation.query:
        name, required = parameter["name"], parameter.get("required", False)
        integer = parameter["schema"]["type"] == "integer"
        annotation = "int" if integer else "str"
        arguments.append(f"{name}: {annotation}" if required else f"{name}: {annotation} | None = None")
        if parameter["name"] == "limit":
            bounds(parameter)
            query.append(f"({name!r}, _wire.page_limit({name}))")
        elif integer:
            low, high = bounds(parameter)
            query.append(f"({name!r}, _wire.integer_parameter({name}, {low!r}, {high!r}, {required}))")
        else:
            query.append(f"({name!r}, _wire.text_parameter({name}, {required}))")
    call = [f"self._prefix + {operation.path!r} + _wire.query([{', '.join(query)}])", f"method={operation.method!r}"]
    if operation.idempotent:
        arguments.append("idempotency_key: str")
        call.append("idempotency_key=_wire.idempotency_key(idempotency_key)")
    if operation.body is not None:
        if operation.body_type == "application/json":
            arguments.append(f"body: {request}")
            call.append("body=body.to_wire()")
        else:
            assert operation.body_type == "application/octet-stream", operation.id
            arguments.append("body: bytes")
            call.append("data=_wire.octets(body)")
    signature = ", ".join(["self", "*"] + arguments) if arguments else "self"
    return (f"    def {snake(operation.id)}({signature}) -> {response}:\n"
            f"        return {response}.from_wire(self._client.request({', '.join(call)}))")


AUTHORIZATION_RS = """
impl Client {
    pub async fn check_authorization(&self, check: &AuthorizationCheck, proof: &str)
        -> Result<AuthorizationDecision, Error>
    {
        self.authorization_decision(PATH_CHECK, check, proof).await
    }

    pub async fn check_settings_permission(&self, check: &SettingsPermissionCheck, proof: &str)
        -> Result<AuthorizationDecision, Error>
    {
        self.authorization_decision(PATH_SETTINGS, check, proof).await
    }

    pub async fn check_diagnosis_group_access(&self, check: &DiagnosisGroupAccessCheck, proof: &str)
        -> Result<AuthorizationDecision, Error>
    {
        self.authorization_decision(PATH_DIAGNOSIS_GROUPS, check, proof).await
    }

    async fn authorization_decision(&self, path: &str, check: &impl Serialize, proof: &str)
        -> Result<AuthorizationDecision, Error>
    {
        let payload = serde_json::to_value(check).map_err(|_| Error::InvalidDecision)?;
        let decision: AuthorizationDecision = self.request(Method::POST, path, proof, Some(&payload), None).await?;
        if !(1..=9_007_199_254_740_991).contains(&decision.policy_revision) {
            return Err(Error::InvalidDecision);
        }
        Ok(decision)
    }

    /// Which members may use the calling application now. `ApplicationAccess` signs, keeps and retries for you.
    pub async fn check_application_access(&self, check: &ApplicationAccessCheck, proof: &str)
        -> Result<ApplicationAccessDecision, Error>
    {
        let payload = serde_json::to_value(check).map_err(|_| Error::InvalidDecision)?;
        let decision: ApplicationAccessDecision = self.request(Method::POST, PATH_APPLICATION_ACCESS, proof, Some(&payload), None).await?;
        if !(1..=9_007_199_254_740_991).contains(&decision.policy_revision)
            || !decision.allowed_member_ids.iter().all(|id| check.member_ids.iter().any(|asked| asked.eq_ignore_ascii_case(id)))
        {
            return Err(Error::InvalidDecision);
        }
        // The service answers in lowercase; the caller gets its own spelling back.
        let allowed_member_ids = check.member_ids.iter()
            .filter(|asked| decision.allowed_member_ids.iter().any(|id| asked.eq_ignore_ascii_case(id))).cloned().collect();
        Ok(ApplicationAccessDecision { allowed_member_ids, ..decision })
    }

    /// The current holds of these members, for something that must end with their access. A member without access is absent.
    pub async fn open_access_holds(&self, check: &ApplicationAccessCheck, proof: &str) -> Result<AccessHolds, Error> {
        let payload = serde_json::to_value(check).map_err(|_| Error::InvalidDecision)?;
        let mut answer: AccessHolds = self.request(Method::POST, PATH_ACCESS_HOLDS, proof, Some(&payload), None).await?;
        // The service answers in lowercase; the caller gets its own spelling back.
        if answer.holds.len() > check.member_ids.len() { return Err(Error::InvalidDecision); }
        for hold in &mut answer.holds {
            hold.member_id = check.member_ids.iter().find(|asked| asked.eq_ignore_ascii_case(&hold.member_id))
                .ok_or(Error::InvalidDecision)?.clone();
        }
        Ok(answer)
    }

    /// The state of every hold asked for, in that order. Only "ended" is a reason to delete, only "standing" one to go on.
    pub async fn check_access_holds(&self, check: &AccessHoldCheck, proof: &str) -> Result<AccessHoldAnswer, Error> {
        let payload = serde_json::to_value(check).map_err(|_| Error::InvalidDecision)?;
        let mut answer: AccessHoldAnswer = self.request(Method::POST, PATH_ACCESS_HOLDS_CHECK, proof, Some(&payload), None).await?;
        if answer.holds.len() != check.hold_ids.len() { return Err(Error::InvalidDecision); }
        for (hold, asked) in answer.holds.iter_mut().zip(&check.hold_ids) {
            if !hold.hold_id.eq_ignore_ascii_case(asked) { return Err(Error::InvalidDecision); }
            hold.hold_id.clone_from(asked);
        }
        Ok(answer)
    }

    /// The mark of the installation. Another one than before means that older data was put back.
    pub async fn read_data_mark(&self, question: &DataMarkQuestion, proof: &str) -> Result<DataMark, Error> {
        let payload = serde_json::to_value(question).map_err(|_| Error::InvalidDecision)?;
        let answer: DataMark = self.request(Method::POST, PATH_DATA_MARK, proof, Some(&payload), None).await?;
        if answer.data_mark.len() != 64 || !answer.data_mark.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f')) {
            return Err(Error::InvalidDecision);
        }
        Ok(answer)
    }

    pub async fn check_current_group_membership(&self, check: &GroupMembershipCheck, proof: &str)
        -> Result<GroupMembershipDecision, Error>
    {
        let payload = serde_json::to_value(check).map_err(|_| Error::InvalidDecision)?;
        let decision: GroupMembershipDecision = self.request(Method::POST, PATH_GROUPS, proof, Some(&payload), None).await?;
        if !(1..=9_007_199_254_740_991).contains(&decision.policy_revision) {
            return Err(Error::InvalidDecision);
        }
        Ok(decision)
    }
}
"""

AUTHORIZATION_PY = """
def _revision(result):
    if (type(result.get("policyRevision")) is not int
            or not 1 <= result["policyRevision"] <= 9007199254740991):
        raise ValueError("Invalid authorization decision")


def check_authorization(send, check: AuthorizationCheck) -> AuthorizationDecision:
    return _decision(send(PATH_CHECK, method="POST", body=check.to_wire()))


def check_settings_permission(send, check: SettingsPermissionCheck) -> AuthorizationDecision:
    return _decision(send(PATH_SETTINGS, method="POST", body=check.to_wire()))

def check_diagnosis_group_access(send, check: DiagnosisGroupAccessCheck) -> AuthorizationDecision:
    return _decision(send(PATH_DIAGNOSIS_GROUPS, method="POST", body=check.to_wire()))


def check_application_access(send, check: ApplicationAccessCheck) -> ApplicationAccessDecision:
    result = send(PATH_APPLICATION_ACCESS, method="POST", body=check.to_wire())
    if not isinstance(result, dict):
        raise ValueError("Invalid authorization decision")
    _revision(result)
    try:
        decision = ApplicationAccessDecision.from_wire(result)
    except ValueError:
        raise ValueError("Invalid authorization decision") from None
    # The service answers in lowercase; the caller gets its own spelling back.
    allowed = {item.lower() for item in decision.allowedMemberIds}
    if not allowed <= {item.lower() for item in check.memberIds}:
        raise ValueError("Invalid authorization decision")
    return ApplicationAccessDecision([item for item in check.memberIds if item.lower() in allowed], decision.policyRevision)


def _answer(model, result):
    try:
        return model.from_wire(result)
    except ValueError:
        raise ValueError("Invalid authorization decision") from None


def open_access_holds(send, check: ApplicationAccessCheck) -> AccessHolds:
    \"\"\"The current holds of these members, for something that must end with their access. A member without access is absent.\"\"\"
    answer = _answer(AccessHolds, send(PATH_ACCESS_HOLDS, method="POST", body=check.to_wire()))
    # The service answers in lowercase; the caller gets its own spelling back.
    asked = {item.lower(): item for item in check.memberIds}
    if len(answer.holds) > len(check.memberIds) or any(hold.memberId.lower() not in asked for hold in answer.holds):
        raise ValueError("Invalid authorization decision")
    return AccessHolds([AccessHold(asked[hold.memberId.lower()], hold.holdId) for hold in answer.holds])


def check_access_holds(send, check: AccessHoldCheck) -> AccessHoldAnswer:
    \"\"\"The state of every hold asked for, in that order. Only "ended" is a reason to delete, only "standing" one to go on.\"\"\"
    answer = _answer(AccessHoldAnswer, send(PATH_ACCESS_HOLDS_CHECK, method="POST", body=check.to_wire()))
    if [hold.holdId.lower() for hold in answer.holds] != [item.lower() for item in check.holdIds]:
        raise ValueError("Invalid authorization decision")
    return AccessHoldAnswer([CheckedAccessHold(asked, hold.state) for asked, hold in zip(check.holdIds, answer.holds)])


def read_data_mark(send, question: DataMarkQuestion) -> DataMark:
    \"\"\"The mark of the installation. Another one than before means that older data was put back.\"\"\"
    answer = _answer(DataMark, send(PATH_DATA_MARK, method="POST", body=question.to_wire()))
    if len(answer.dataMark) != 64 or not set(answer.dataMark) <= set("0123456789abcdef"):
        raise ValueError("Invalid authorization decision")
    return answer


def _decision(result) -> AuthorizationDecision:
    if (not isinstance(result, dict) or result.get("decision") not in ("allow", "deny")
            or not isinstance(result.get("validUntil"), str)):
        raise ValueError("Invalid authorization decision")
    _revision(result)
    return AuthorizationDecision(result["decision"], result["policyRevision"], result["validUntil"])


def check_current_group_membership(send, check: GroupMembershipCheck) -> GroupMembershipDecision:
    result = send(PATH_GROUPS, method="POST", body=check.to_wire())
    if not isinstance(result, dict):
        raise ValueError("Invalid authorization decision")
    _revision(result)
    try:
        return GroupMembershipDecision.from_wire(result)
    except ValueError:
        raise ValueError("Invalid authorization decision") from None
"""

AUTHORIZATION_TS = """
/** The transport supplies a scoped proof using the caller's workload identity. */
export interface WorkloadTransport {
  (path: string, options: {method: string; body: string}): Promise<unknown>
}

export async function checkAuthorization(send: WorkloadTransport, check: AuthorizationCheck): Promise<AuthorizationDecision> {
  return authorizationDecision(await send(PATH_CHECK, {method: "POST", body: JSON.stringify(check)}))
}

export async function checkSettingsPermission(send: WorkloadTransport, check: SettingsPermissionCheck): Promise<AuthorizationDecision> {
  return authorizationDecision(await send(PATH_SETTINGS, {method: "POST", body: JSON.stringify(check)}))
}

export async function checkDiagnosisGroupAccess(send: WorkloadTransport, check: DiagnosisGroupAccessCheck): Promise<AuthorizationDecision> {
  return authorizationDecision(await send(PATH_DIAGNOSIS_GROUPS, {method: "POST", body: JSON.stringify(check)}))
}

function authorizationDecision(result: unknown): AuthorizationDecision {
  if (!result || typeof result !== 'object') throw new TypeError('Invalid authorization decision')
  const {decision, policyRevision, validUntil} = result as Partial<AuthorizationDecision>
  if ((decision !== 'allow' && decision !== 'deny') || typeof policyRevision !== 'number' ||
      !Number.isSafeInteger(policyRevision) || policyRevision < 1 || typeof validUntil !== 'string') {
    throw new TypeError('Invalid authorization decision')
  }
  return {decision, policyRevision, validUntil}
}
"""


def authorization_paths(found, language):
    paths = {operation.id: operation.path for operation in found}
    assert all(operation.method == "POST" for operation in found)
    if language == "rs":
        return (f'pub const PATH_CHECK: &str = {json.dumps(paths["checkAuthorization"])};\n'
                f'pub const PATH_SETTINGS: &str = {json.dumps(paths["checkSettingsPermission"])};\n'
                f'pub const PATH_DIAGNOSIS_GROUPS: &str = {json.dumps(paths["checkDiagnosisGroupAccess"])};\n'
                f'pub const PATH_APPLICATION_ACCESS: &str = {json.dumps(paths["checkApplicationAccess"])};\n'
                f'pub const PATH_ACCESS_HOLDS: &str = {json.dumps(paths["openAccessHolds"])};\n'
                f'pub const PATH_ACCESS_HOLDS_CHECK: &str = {json.dumps(paths["checkAccessHolds"])};\n'
                f'pub const PATH_DATA_MARK: &str = {json.dumps(paths["readDataMark"])};\n'
                f'pub const PATH_GROUPS: &str = {json.dumps(paths["checkCurrentGroupMembership"])};')
    if language == "py":
        return (f'PATH_CHECK = {paths["checkAuthorization"]!r}\n'
                f'PATH_SETTINGS = {paths["checkSettingsPermission"]!r}\n'
                f'PATH_DIAGNOSIS_GROUPS = {paths["checkDiagnosisGroupAccess"]!r}\n'
                f'PATH_APPLICATION_ACCESS = {paths["checkApplicationAccess"]!r}\n'
                f'PATH_ACCESS_HOLDS = {paths["openAccessHolds"]!r}\n'
                f'PATH_ACCESS_HOLDS_CHECK = {paths["checkAccessHolds"]!r}\n'
                f'PATH_DATA_MARK = {paths["readDataMark"]!r}\n'
                f'PATH_GROUPS = {paths["checkCurrentGroupMembership"]!r}')
    return (f'const PATH_CHECK = {json.dumps(paths["checkAuthorization"])}\n'
            f'const PATH_SETTINGS = {json.dumps(paths["checkSettingsPermission"])}\n'
            f'const PATH_DIAGNOSIS_GROUPS = {json.dumps(paths["checkDiagnosisGroupAccess"])}')


def operation_list(language, ids):
    if language == "rs":
        return "pub const OPERATIONS: &[&str] = &[\n" + "".join(f'    "{i}",\n' for i in ids) + "];"
    if language == "py":
        return "OPERATIONS = (\n" + "".join(f"    {i!r},\n" for i in ids) + ")"
    return "export const OPERATIONS = [\n" + "".join(f"  '{i}',\n" for i in ids) + "] as const"


def header(language):
    return f"{'#' if language == 'py' else '//'} Generated by {GENERATOR}. Do not edit."


OFFICE_RS = """
/// Office resources capability client. The route prefix comes from capability discovery, for
/// example `/api/v1/plugins/org.fuzzypeanut.documents`, and is joined to the client's origin only.
pub struct OfficeResources<'a> {
    client: &'a Client,
    prefix: String,
}

impl<'a> OfficeResources<'a> {
    pub fn new(client: &'a Client, prefix: &str) -> Result<Self, Error> {
        if !super::is_route_prefix(prefix) { return Err(Error::Path); }
        Ok(Self { client, prefix: prefix.to_owned() })
    }

    fn path(&self, path: &str, query: &[(&str, Option<String>)]) -> String {
        format!("{}{}{}", self.prefix, path, super::query_string(query))
    }
}
"""

OFFICE_PY = """
class OfficeResources:
    \"\"\"Office resources capability client joined to a discovered route prefix on the client's origin.\"\"\"

    def __init__(self, client, prefix: str):
        self._client = client
        self._prefix = _wire.route_prefix(prefix)
"""


def workload(module, language):
    contract, spec = CONTRACTS[module], load(module)
    models = Models(module, spec)
    found = operations(spec)
    for operation in found:
        prefix = "/api/v1/" if contract["base"] == "absolute" else "/"
        assert operation.path.startswith(prefix), operation.id
    names = workload_operation_models(models, found) if module != "authorization" else {}
    ids = [operation.id for operation in found]
    if language == "rs":
        imports = ["use serde::{Deserialize, Serialize};"]
        if module == "authorization":
            imports[:0] = ["use super::{Client, Error};", "use reqwest::Method;"]
        elif found:
            imports[:0] = ["use super::{check_idempotency_key, page_limit, Body, Client, Error};",
                           "use reqwest::Method;"]
        parts = list(rust_models(models)) + [operation_list("rs", ids)]
        if module == "authorization":
            parts += [authorization_paths(found, "rs"), AUTHORIZATION_RS.strip()]
        elif found:
            methods = "\n\n".join(rust_operation(operation, names, contract) for operation in found)
            parts.append(OFFICE_RS.strip() + "\n\nimpl OfficeResources<'_> {\n" + methods + "\n}")
    else:
        imports = ["from dataclasses import dataclass", "from typing import ClassVar, Literal", "", "from . import _wire"]
        if module == "authorization":
            imports.insert(1, "from enum import StrEnum")
        parts = list(python_models(models)) + [operation_list("py", ids)]
        if module == "authorization":
            parts += [authorization_paths(found, "py"), AUTHORIZATION_PY.strip()]
        elif found:
            methods = "\n\n".join(python_operation(operation, names) for operation in found)
            parts.append(OFFICE_PY.strip() + "\n\n" + methods)
    gap = "\n\n\n" if language == "py" else "\n\n"
    return header(language) + "\n" + "\n".join(imports) + gap + gap.join(parts) + "\n"


# ---------------------------------------------------------------------------------------------
# Browser client (TypeScript)
# ---------------------------------------------------------------------------------------------

def ts_literal(value):
    return json.dumps(value).replace('"', "'")


def ts_type(field, indent="  "):
    if field is True or field == {}:
        return "unknown"
    if "$ref" in field:
        name = field["$ref"].split("/")[-1]
        if field["$ref"].startswith("../settings/v1.openapi.json#/components/schemas/"):
            name = f"import('./plugin-settings.js').{name}"
        if field.get("properties"):
            siblings = {key: value for key, value in field.items() if key != "$ref"}
            return f"{name} & {ts_type(siblings, indent)}"
        return name
    if "oneOf" in field or "anyOf" in field:
        return " | ".join(ts_type(option, indent) for option in field.get("oneOf", field.get("anyOf")))
    if "const" in field:
        return ts_literal(field["const"])
    if "enum" in field:
        return " | ".join(ts_literal(value) for value in field["enum"])
    kinds = field.get("type", "object")
    if isinstance(kinds, list):
        return " | ".join(ts_type({**field, "type": kind}, indent) for kind in kinds)
    if kinds == "array":
        item = ts_type(field["items"], indent)
        return f"({item})[]" if "|" in item else f"{item}[]"
    if kinds == "object":
        properties = field.get("properties")
        extra = field.get("additionalProperties")
        if not properties:
            return f"Record<string, {ts_type(extra, indent) if isinstance(extra, dict) else 'unknown'}>"
        required = set(field.get("required", []))
        inner = indent + "  "
        lines = [f"{inner}{key if re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', key) else ts_literal(key)}"
                 f"{'' if key in required else '?'}: {ts_type(value, inner)}" for key, value in properties.items()]
        return "{\n" + "\n".join(lines) + f"\n{indent}}}"
    return {"string": "string", "integer": "number", "number": "number", "boolean": "boolean", "null": "null"}[kinds]


def ts_parameter(name):
    return {"X-FP-Organization": "organization", "If-Match": "ifMatch",
            "X-FP-Include-Shared-Books": "includeSharedBooks",
            "X-FP-Include-Inherited": "includeInherited"}.get(name, camel(snake(name)))


def ts_operation(operation, contract):
    fields, headers, query = [], [], []
    if contract["base"] == "settings":
        fields.append("path: string")
        fields.append("organization: string")
        headers.append("'X-FP-Organization': params.organization")
    for parameter in operation.path_parameters:
        schema = parameter["schema"]
        fields.append(f"{parameter['name']}: {ts_type(schema) if 'enum' in schema else 'string'}")
    for parameter in operation.headers:
        name = ts_parameter(parameter["name"])
        schema = parameter["schema"]
        kind = ts_type(schema) if "enum" in schema else "string"
        fields.append(f"{name}{'' if parameter.get('required') else '?'}: {kind}")
        headers.append(f"'{parameter['name']}': params.{name}")
    for parameter in operation.query:
        name, schema = parameter["name"], parameter["schema"]
        integer = schema["type"] == "integer"
        fields.append(f"{name}{'' if parameter.get('required') else '?'}: {'number' if integer else 'string'}")
        if integer:
            query.append(f"{name}: integerParameter(params.{name}, {schema.get('minimum', 'undefined')}, "
                         f"{schema.get('maximum', 'undefined')})")
        else:
            query.append(f"{name}: params.{name}")
    if operation.idempotent:
        fields.append("idempotencyKey: string")
        headers.append("'Idempotency-Key': idempotencyKey(params.idempotencyKey)")
    request_type = None
    opaque = False
    if operation.body is not None:
        assert operation.body_type == "application/json", operation.id
        request_type = pascal(operation.id) + "Request"
        # An opaque JSON document may be supplied already serialized and is then sent unchanged.
        opaque = operation.body.get("type") == "object" and not operation.body.get("properties")
        fields.append(f"body: {request_type}{' | string' if opaque else ''}")
    name = operation.id
    if contract["base"] == "settings":
        assert operation.path.startswith("/settings/"), operation.id
        suffix = re.sub(r"\{(\w+)\}", r"${pathSegment(params.\1)}", operation.path[len("/settings"):])
        path = "`${applicationSettingsPath(params.path)}" + suffix + "`"
    elif operation.path_parameters:
        path = "`" + re.sub(r"\{(\w+)\}", r"${pathSegment(params.\1)}", operation.path) + "`"
    else:
        path = f"'{operation.path}'"
    if query:
        path += f" + queryString({{{', '.join(query)}}})"
    parameters = f"params: {{{'; '.join(fields)}}}" if fields else ""
    if (operation.response_type is not None and not operation.json_response) or operation.status.startswith("3"):
        # Browser navigations and module loads: the browser requests these URLs itself.
        assert operation.method == "GET", name
        return (f"/** URL of {operation.method} {operation.path}, which the browser loads itself. */\n"
                f"export function {name}Url({parameters}): string {{\n  return {path}\n}}"), None, None
    response_type = pascal(name) + "Response"
    parts = [f"method: '{operation.method}'"]
    if headers:
        parts.append(f"headers: {{{', '.join(headers)}}}")
    if request_type:
        parts.append("body: " + ("typeof params.body === 'string' ? params.body : JSON.stringify(params.body)"
                                 if opaque else "JSON.stringify(params.body)"))
    signature = f"{parameters}, options: OperationOptions = {{}}" if parameters else "options: OperationOptions = {}"
    return (f"export function {name}({signature}): Promise<{response_type}> {{\n"
            f"  return operation<{response_type}>({path}, {{{', '.join(parts)}}}, options)\n}}"), request_type, response_type


def typescript(module):
    contract, spec = CONTRACTS[module], load(module)
    found = operations(spec)
    for operation in found:
        assert operation.path.startswith("/api/v1/") or contract["base"] == "settings", operation.id
    parts = [f"export type {name} = {ts_type(schema, '')}"
             for name, schema in spec.get("components", {}).get("schemas", {}).items()]
    functions = []
    for operation in found:
        function, request_type, response_type = ts_operation(operation, contract)
        if request_type:
            parts.append(f"export type {request_type} = {ts_type(operation.body, '')}")
        if response_type:
            parts.append(f"export type {response_type} = "
                         f"{ts_type(operation.response, '') if operation.response else 'unknown'}")
        functions.append(function)
    helpers = [helper for helper in ("applicationSettingsPath", "idempotencyKey", "integerParameter", "pathSegment", "queryString", "routePath")
               if any(helper + "(" in function for function in functions)]
    if any("operation<" in function for function in functions):
        helpers = ["operation", "type OperationOptions"] + helpers
    text = header("ts") + f"\nimport {{{', '.join(helpers)}}} from './transport.js'\n\n"
    return text + "\n\n".join(parts + [operation_list("ts", [operation.id for operation in found])] + functions) + "\n"


def authorization_ts_type(models, key, field):
    if "$ref" in field:
        return reference(models, field)
    if field.get("type") == "array":
        return authorization_ts_type(models, key, field["items"]) + "[]"
    if "enum" in field:
        return "CapabilityAvailability" if key == "availability" else " | ".join(map(json.dumps, field["enum"]))
    return {"string": "string", "integer": "number", "object": "Record<string, unknown>"}[field["type"]]


def typescript_authorization():
    spec = load("authorization")
    models = Models("authorization", spec)
    found = operations(spec)
    parts = []
    for name, schema in models.definitions.items():
        if name in TS_AUTHORIZATION_OMITTED:
            continue
        if name == "CapabilityStatus":
            values = schema["properties"]["availability"]["enum"]
            parts.append("export type CapabilityAvailability = " + " | ".join(map(json.dumps, values)))
        required = set(schema["required"])
        body = "\n".join(f"  {key}{'' if key in required else '?'}: {authorization_ts_type(models, key, field)}"
                         for key, field in schema["properties"].items())
        parts.append(f"export interface {name} {{\n{body}\n}}")
    ids = [operation.id for operation in found if operation.id in TS_AUTHORIZATION_OPERATIONS]
    return (header("ts") + "\n\n" + "\n\n".join(parts) + "\n\n" + operation_list("ts", ids) + "\n"
            + authorization_paths(found, "ts") + "\n\n" + AUTHORIZATION_TS.strip() + "\n")


# ---------------------------------------------------------------------------------------------

FILES = {
    ("rs", "authorization"): "components/sdk-rust/src/authorization.rs",
    ("rs", "office_resources"): "components/sdk-rust/src/office_resources.rs",
    ("rs", "recipient_discovery"): "components/sdk-rust/src/recipient_discovery.rs",
    ("py", "authorization"): "components/sdk-python/fuzzypeanut_sdk/authorization.py",
    ("py", "office_resources"): "components/sdk-python/fuzzypeanut_sdk/office_resources.py",
    ("py", "recipient_discovery"): "components/sdk-python/fuzzypeanut_sdk/recipient_discovery.py",
    ("ts", "authorization"): "components/sdk-typescript/src/authorization.ts",
    ("ts", "shell"): "components/sdk-typescript/src/shell.ts",
    ("ts", "appearance"): "components/sdk-typescript/src/appearance.ts",
    ("ts", "plugin_settings"): "components/sdk-typescript/src/plugin-settings.ts",
}


def generate(language, module):
    if language == "ts":
        return typescript_authorization() if module == "authorization" else typescript(module)
    return workload(module, language)


def definition_pattern(language, operation_id):
    if language == "rs":
        return rf"\n    pub async fn {snake(operation_id)}\("
    if language == "py":
        return rf"\ndef {snake(operation_id)}\(|\n    def {snake(operation_id)}\("
    return rf"\nexport (async )?function {operation_id}(Url)?\("


def listed_operations(language, text):
    start = text.index("OPERATIONS")
    end = text.index(")" if language == "py" else "]", text.index("\n", start))
    return re.findall(r"^\s+['\"]([A-Za-z]+)['\"],$", text[start:end], re.M)


def coverage(texts):
    """Every in-scope operationId is listed and defined by each target SDK, and nothing else is."""
    failures = []
    for module, contract in CONTRACTS.items():
        found = [operation.id for operation in operations(load(module))]
        if len(found) != contract["operations"] or len(set(found)) != len(found):
            failures.append(f"{module}: expected {contract['operations']} unique operations, found {len(found)}")
        for language in contract["sdks"]:
            expected = list(TS_AUTHORIZATION_OPERATIONS) if (language, module) == ("ts", "authorization") else found
            text = texts[FILES[language, module]]
            listed = listed_operations(language, text)
            if listed != expected:
                failures.append(f"{language} {module}: OPERATIONS lists {listed}, expected {expected}")
            for operation_id in expected:
                if not re.search(definition_pattern(language, operation_id), text):
                    failures.append(f"{language} {module}: no generated function for {operation_id}")
    return failures


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    texts = {path: generate(language, module) for (language, module), path in FILES.items()}
    failures = coverage(texts)
    for name, data in texts.items():
        target = ROOT / name
        if args.check:
            if not target.exists() or target.read_text() != data:
                failures.append(f"Generated SDK file differs: {name}")
        else:
            target.write_text(data)
    if failures:
        raise SystemExit("\n".join(failures))
    print(f"PASS {len(texts)} generated SDK files; operation coverage "
          + ", ".join(f"{module}={contract['operations']}" for module, contract in CONTRACTS.items()))


if __name__ == "__main__":
    main()
