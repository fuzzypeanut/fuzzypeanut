"""The real fp binary against the real Registry binary and cookiecutter 2.6.0. Run by run.sh, offline."""
import copy
import hashlib
import json
import os
from pathlib import Path
import resource
import shutil
import stat
import subprocess
import sys
import tempfile

FP, REGISTRY, TEMPLATES = "/fp/fp", "/fp/fp-registry", Path("/templates")
LANGUAGES = ("rust", "typescript", "python")
AWKWARD = {"plugin_name": "Équipe's Notes & <Tags> 🥜", "plugin_slug": "team-notes", "publisher": "io.github.someone",
           "github_owner": "Some-One", "license": "MIT", "author": "A. O'Neil <a@example.invalid>",
           "description": 'Notes with "quotes", <tags> & backslashes \\ for the équipe 🥜'}
work = Path(tempfile.mkdtemp())


def run(*command, cwd="/tmp"):
    return subprocess.run([str(part) for part in command], cwd=cwd, capture_output=True, text=True, timeout=60)


def snapshot(root):
    """Every path below root, with its type, executable bit and contents."""
    found = {}
    for path in sorted(root.rglob("*")):
        mode = path.lstat().st_mode
        found[str(path.relative_to(root))] = ("dir",) if stat.S_ISDIR(mode) else (bool(mode & 0o111), path.read_bytes())
    return found


def passed(text):
    print("PASS", text, flush=True)


# A-4, A-5: the same trees as cookiecutter, and the Registry accepts their manifests.
projects = {}
for language in LANGUAGES:
    for kind in ("application", "provider"):
        for label, answers in (("default", {}), ("awkward", AWKWARD)):
            given = [f"{name}={value}" for name, value in {**answers, "kind": kind}.items()]
            ours, theirs = work / f"{language}-{kind}-{label}", work / f"{language}-{kind}-{label}-cookiecutter"
            ours.mkdir()
            theirs.mkdir()
            result = run(FP, "plugin", "new", "--template", TEMPLATES / language, "--into", ours, *given)
            assert result.returncode == 0, result.stderr
            reference = run(sys.executable, "-m", "cookiecutter", "--no-input", "-o", theirs, TEMPLATES / language, *given)
            assert reference.returncode == 0, reference.stderr
            mine, other = snapshot(ours), snapshot(theirs)
            assert mine.keys() == other.keys(), mine.keys() ^ other.keys()
            different = [path for path in mine if mine[path] != other[path]]
            assert not different, (language, kind, label, different)
            project, = ours.iterdir()
            result = run(FP, "plugin", "validate", project)
            assert result.returncode == 0 and "not packaged yet" in result.stderr, result.stderr
            assert "warning" not in result.stderr, result.stderr
            assert run(REGISTRY, "validate-local", project / "plugin.json").returncode == 0
            projects[language, kind, label] = project
    passed(f"{language}: application and provider equal cookiecutter's output, and both validators accept them")

# A-6: refused before anything is written.
empty = work / "refused"
empty.mkdir()
for language in LANGUAGES:
    for answer in ("plugin_slug=Bad_Slug", "publisher=example", "plugin_slug=1abc", "github_owner=bad/owner",
                   "plugin_id=org.other.hello-world", "kind=library", "plugin_slug=../escape", "plugin_name=",
                   "plugin_name=" + "x" * 101, "license=GPL-3.0-only", "colour=red", "description=" + "x" * 16385, "description=two\nlines",
                   "author={{ cookiecutter }}", 'plugin_name=a "quoted" name', "publisher=org." + "x" * 120):
        result = run(FP, "plugin", "new", "--template", TEMPLATES / language, "--into", empty, answer)
        assert result.returncode == 1 and result.stderr.startswith("error: "), (answer, result)
        assert not list(empty.iterdir()), answer
passed("bad answers are refused and nothing is written")


def template(change):
    root = Path(tempfile.mkdtemp(dir=work))
    shutil.copytree(TEMPLATES / "rust", root / "t", ignore=shutil.ignore_patterns(".git"))
    change(root / "t", root / "t" / "{{cookiecutter.plugin_slug}}")
    return root / "t"


def append(path, text):
    path.write_text(path.read_text() + text)


def questions(root, change):
    path = root / "cookiecutter.json"
    value = json.loads(path.read_text())
    change(value)
    path.write_text(json.dumps(value))


def linked(directory):
    outside = Path(tempfile.mkdtemp(dir=work)) / "outside"
    shutil.move(directory, outside)
    (outside / "secret.key").write_text("OUTSIDE")
    directory.symlink_to(outside)


def readme(text):
    return lambda root, project: (project / "README.md").write_text(text)


def growing(length, text, name=None):
    """A long default that `text` repeats, in a file or in the default of the question `name`."""
    def change(root, project):
        questions(root, lambda value: value.update({"description": "a" * length, **({name: text} if name else {})}))
        if not name:
            (project / "README.md").write_text(text)
    return change


def limited():
    """Too little for the products of lengths below: a filter that builds its result first aborts."""
    resource.setrlimit(resource.RLIMIT_AS, (128 * 1024 * 1024,) * 2)


REPLACE, EMPTY = ("{{ cookiecutter.description|replace(" + start + ",cookiecutter.description) }}" for start in ("'a'", "''"))


for label, change, code in (
    ("a changed post hook", lambda root, project: append(root / "hooks/post_gen_project.py", "\n"), "TEMPLATE_UNSUPPORTED"),
    ("a changed pre hook", lambda root, project: append(root / "hooks/pre_gen_project.py", "\n"), "TEMPLATE_UNSUPPORTED"),
    ("a missing hook", lambda root, project: (root / "hooks/pre_gen_project.py").unlink(), "TEMPLATE_UNAVAILABLE"),
    ("a symbolic link", lambda root, project: (project / "link").symlink_to("/etc/passwd"), "TEMPLATE_UNSUPPORTED"),
    ("a linked directory", lambda root, project: (project / "link").symlink_to("/etc"), "TEMPLATE_UNSUPPORTED"),
    ("a linked project directory", lambda root, project: linked(project), "TEMPLATE_UNSUPPORTED"),
    ("a linked hooks directory", lambda root, project: linked(root / "hooks"), "TEMPLATE_UNSUPPORTED"),
    ("nested loops", readme("{% for a in range(9999) %}{% for b in range(9999) %}{% endfor %}{% endfor %}"), "TEMPLATE_UNSUPPORTED"),
    ("a long operator chain", readme("{{ 1" + "~1" * 30000 + " }}"), "TEMPLATE_UNSUPPORTED"),
    ("a long filter chain", readme("{{ 1" + "|lower" * 10000 + " }}"), "TEMPLATE_UNSUPPORTED"),
    ("a deep expression", readme("{{ " + "(" * 30000 + "1" + ")" * 30000 + " }}"), "TEMPLATE_UNSUPPORTED"),
    ("deep blocks", readme("{% if 1 %}" * 900 + "{% endif %}" * 900), "TEMPLATE_UNSUPPORTED"),
    ("a macro", readme("{% macro f() %}{{ f() }}{% endmacro %}{{ f() }}"), "TEMPLATE_UNSUPPORTED"),
    ("a value that grows", readme("{{ 'aa'" + "|replace('a','aaaaaa')" * 9 + " }}"), "TEMPLATE_UNSUPPORTED"),
    ("a long default", growing(60000, REPLACE), "TEMPLATE_UNSUPPORTED"),
    ("a long default used by a question", growing(60000, REPLACE, "author"), "TEMPLATE_UNSUPPORTED"),
    ("a replacement that multiplies", growing(16000, REPLACE), "a value is too long"),
    ("a replacement of nothing", growing(16000, EMPTY), "a value is too long"),
    ("a question that multiplies", growing(16000, REPLACE, "author"), "a value is too long"),
    ("a question that replaces nothing", growing(16000, EMPTY, "author"), "a value is too long"),
    ("joined values", growing(16000, "{{ " + "~".join(["cookiecutter.description"] * 4) + " }}"), "a value is too long"),
    ("a FIFO", lambda root, project: os.mkfifo(project / "pipe"), "TEMPLATE_UNSUPPORTED"),
    ("a large source", readme("x" * 70000), "TEMPLATE_UNSUPPORTED"),
    ("a large file", lambda root, project: (project / "compat/large").write_bytes(b"x" * 1100000), "TEMPLATE_UNSUPPORTED"),
    ("too many files", lambda root, project: [(project / f"compat/{index}").touch() for index in range(2001)], "TEMPLATE_UNSUPPORTED"),
    ("a long copy pattern", lambda root, project: questions(root, lambda value: value["_copy_without_render"].append("*a" * 60)), "TEMPLATE_UNSUPPORTED"),
    ("a new question", lambda root, project: questions(root, lambda value: value.update(colour="red")), "TEMPLATE_UNSUPPORTED"),
    ("an undefined variable", lambda root, project: append(project / "README.md", "{{ cookiecutter.missing }}"), "TEMPLATE_UNSUPPORTED"),
    ("another tag", lambda root, project: append(project / "README.md", "{% include '/etc/passwd' %}"), "TEMPLATE_UNSUPPORTED"),
    ("a manifest the Registry refuses", lambda root, project: (project / "plugin.json").write_text("{}"), "INVALID_MANIFEST"),
    ("no manifest", lambda root, project: (project / "plugin.json").unlink(), "TEMPLATE_UNSUPPORTED"),
):
    result = subprocess.run([FP, "plugin", "new", "--template", template(change), "--into", empty], capture_output=True,
                            text=True, timeout=60, preexec_fn=limited)
    assert result.returncode == 1 and code in result.stderr, (label, result)
    assert "root:" not in result.stderr and not list(empty.iterdir()), label
passed("changed hooks, links, unknown questions and broken templates are refused and nothing is written")

for existing in ("directory", "file", "dangling link"):
    into = Path(tempfile.mkdtemp(dir=work))
    target = into / "hello-world"
    {"directory": target.mkdir, "file": target.touch, "dangling link": lambda: target.symlink_to("nowhere")}[existing]()
    result = run(FP, "plugin", "new", "--template", TEMPLATES / "rust", "--into", into)
    assert result.returncode == 1 and "DESTINATION_EXISTS" in result.stderr, result
    assert [path.name for path in into.iterdir()] == ["hello-world"] and (existing != "directory" or not list(target.iterdir()))
# A pattern with many stars is allowed, and must not take exponential time.
starred = template(lambda root, project: (questions(root, lambda value: value["_copy_without_render"].insert(0, "*a" * 14 + "*b")),
                                          (project / ("a" * 190)).touch()))
into = Path(tempfile.mkdtemp(dir=work))
assert run(FP, "plugin", "new", "--template", starred, "--into", into).returncode == 0
# A link planted at the temporary name, which holds the process ID.
into, outside = Path(tempfile.mkdtemp(dir=work)), Path(tempfile.mkdtemp(dir=work))
result = subprocess.run([FP, "plugin", "new", "--template", TEMPLATES / "rust", "--into", into], capture_output=True, text=True,
                        timeout=60, preexec_fn=lambda: os.symlink(outside, into / f".hello-world.fp-{os.getpid()}"))
assert result.returncode == 1 and "DESTINATION_UNAVAILABLE" in result.stderr, result
assert not list(outside.iterdir()) and [path.is_symlink() for path in into.iterdir()] == [True]
readonly = Path(tempfile.mkdtemp(dir=work))
readonly.chmod(0o555)
for into in (readonly, work / "absent", "/fp"):
    result = run(FP, "plugin", "new", "--template", TEMPLATES / "rust", "--into", into)
    assert result.returncode == 1 and "DESTINATION_UNAVAILABLE" in result.stderr, result
assert not list(readonly.iterdir()) and not (work / "absent").exists()
passed("an existing or unwritable destination is left as it was")

# A-1, A-2: the Registry and fp agree on every verdict and code.
fixtures = {name: json.loads(Path(f"/fixtures/{name}.json").read_text()) for name in ("application", "connector", "ui-extension")}
base = json.loads((projects["rust", "application", "default"] / "plugin.json").read_text())
provider = json.loads((projects["rust", "provider", "default"] / "plugin.json").read_text())


def change(value, path, replacement):
    value = copy.deepcopy(value)
    *parents, last = path
    target = value
    for part in parents:
        target = target[part]
    if replacement is None:
        del target[last]
    elif last == "+":
        target.append(replacement)
    else:
        target[last] = replacement
    return value


permission, route = base["permissions"]["definitions"][0], base["registrations"]["routes"][0]
declaration = {"id": provider["id"] + ".one", "capability": provider["capabilities"]["provided"][0]["id"],
               "contractRange": ">=2.0.0 <3.0.0", "service": "api", "configurationSchema": route["contract"],
               "supportedFeatures": [], "unsupportedFeatures": [], "permissions": [], "scopes": ["organization"],
               "deploymentTargets": ["compose"], "migration": "configuration-only"}
personal = json.loads(Path("/fixtures/settings-declarations.json").read_text().replace("org.fuzzypeanut.calendar", provider["id"]))
personal = change(change(change(provider, ["category"], "infrastructure-provider"), ["providerDeclarations"],
                         [{**declaration, "contractRange": ">=1.0.0 <2.0.0"}]), ["settings"], personal)
# A code of None means: whatever the Registry says.
manifests = [(name, value, None) for name, value in fixtures.items()] + [
    ("template", base, None),
    ("no settings list", change(base, ["settings"], None), "SETTINGS_DECLARATION_REQUIRED"),
    ("not an object", [], "INVALID_MANIFEST"),
    ("a low port", change(base, ["services", 0, "port"], 80), "INVALID_MANIFEST"),
    ("an unknown member", change(base, ["colour"], "red"), "INVALID_MANIFEST"),
    ("a floating image", change(base, ["services", 0, "image", "digest"], "latest"), "INVALID_MANIFEST"),
    ("a repeated permission", change(base, ["permissions", "definitions", "+"], permission), None),
    ("a foreign permission", change(base, ["permissions", "definitions", 0, "id"], "org.other.use"), "NAMESPACE_VIOLATION"),
    ("a named permission that replaces an earlier one", change(change(base, ["permissions", "definitions", 0, "name"], "Use it"),
        ["permissions", "definitions", 0, "replaces"], [base["id"] + ".earlier"]), None),
    ("a permission that replaces a foreign one", change(base, ["permissions", "definitions", 0, "replaces"], ["org.other.use"]),
     "NAMESPACE_VIOLATION"),
    ("a permission that replaces a defined one", change(base, ["permissions", "definitions", 0, "replaces"], [permission["id"]]),
     "DUPLICATE_ID"),
    ("an unknown service", change(base, ["registrations", "routes", 0, "service"], "worker"), "REFERENCE_UNKNOWN"),
    ("an unknown entrypoint", change(base, ["frontend", "entrypoint"], "/other.js"), "REFERENCE_UNKNOWN"),
    ("a foreign route", change(base, ["registrations", "routes", 0, "prefix"], "/api/v1/plugins/org.other"), "ROUTE_CONFLICT"),
    ("two equal routes", change(base, ["registrations", "routes", "+"], {**route, "id": "again"}), "ROUTE_CONFLICT"),
    ("a repeated service", change(base, ["services", "+"], {**base["services"][0], "port": 8081}), "DUPLICATE_ID"),
    ("a migration without a database", change(base, ["services", 0, "storage", "database"], False), "MIGRATION_POLICY"),
    ("its own navigation parent", change(base, ["registrations", "navigation"], {"parent": base["id"], "version": "1.0.0"}), None),
    ("a provider range that misses", change(change(provider, ["category"], "infrastructure-provider"), ["providerDeclarations"], [declaration]),
     "CONTRACT_MISMATCH"),
    ("the withdrawn configuration contract", change(base, ["registrations", "routes", 0, "contract", "path"],
                                                    "/contracts/plugin-configuration/v1.openapi.yaml"), "CONFIGURATION_CONTRACT_WITHDRAWN"),
    ("a personal setting of a provider", personal, "PROVIDER_PERSONAL_SETTING"),
    ("a provider declaration in another category", change(provider, ["providerDeclarations"], [declaration]), "INVALID_MANIFEST"),
]
raw = [(label, json.dumps(value).encode(), code) for label, value, code in manifests] + [
    ("a syntax error", b'{"id": }', "INVALID_JSON"),
    ("a repeated member", b'{"id": 1, "id": 2}', "INVALID_JSON"),
    ("a byte order mark", b"\xef\xbb\xbf{}", "INVALID_JSON"),
    ("invalid UTF-8", b'{"id": "\xff"}', "INVALID_JSON"),
    ("a number out of range", b'{"id": 9007199254740993}', "INVALID_JSON"),
    ("an empty file", b"", "INVALID_JSON"),
    ("more than 256 KiB", b'"' + b"x" * 262144 + b'"', "MANIFEST_TOO_LARGE"),
]
seen = set()
for label, contents, code in raw:
    directory = Path(tempfile.mkdtemp(dir=work))
    (directory / "plugin.json").write_bytes(contents)
    registry = run(REGISTRY, "validate-local", directory / "plugin.json")
    verdict = registry.stderr.strip() if registry.returncode else ""
    assert code is None or verdict == code, (label, verdict)
    result = run(FP, "plugin", "validate", directory / "plugin.json")
    first = result.stderr.split("error: ", 1)[-1].splitlines()[0] if result.stderr else ""
    if verdict:
        assert result.returncode == 1 and first.startswith(verdict + ": ") and len(first) > len(verdict) + 20, (label, verdict, result)
        assert not result.stdout, label
        seen.add(verdict)
    else:
        # The Registry accepts the manifest. fp may still report the contract files, which are not there.
        assert all("ARTIFACT_MISMATCH: /" in line for line in result.stderr.splitlines() if line.startswith("error: ")), (label, result)
passed(f"the Registry and fp agree on {len(raw)} manifests ({', '.join(sorted(seen))})")

broken = Path(tempfile.mkdtemp(dir=work)) / "plugin.json"
broken.write_text(json.dumps(change(base, ["services", 0, "port"], 80)))
assert "  /services/0/port: " in run(FP, "plugin", "validate", broken).stderr
broken.write_text('{\n  "id": }')
assert "line 2 column 9" in run(FP, "plugin", "validate", broken).stderr
hostile = (chr(27), chr(7), chr(0x202E))
broken.write_text(json.dumps(change(base, ["category"], "]0;title".join(hostile))))
result = run(FP, "plugin", "validate", broken)
assert result.returncode == 1 and "/category" in result.stderr
assert not any(character in result.stderr for character in hostile), result.stderr
passed("schema errors name the path, syntax errors the line, and control characters are not printed")

# A-3: the contract files.
source = projects["rust", "application", "default"]
contract = source / "api.openapi.json"
filled = "sha256:" + hashlib.sha256(contract.read_bytes()).hexdigest()


def validate(value, alter=lambda project: None):
    project = Path(tempfile.mkdtemp(dir=work))
    shutil.copy(contract, project)
    (project / "plugin.json").write_text(json.dumps(value))
    alter(project)
    return run(FP, "plugin", "validate", cwd=project)


bound = change(base, ["registrations", "routes", 0, "contract", "digest"], filled)
assert validate(bound).returncode == 0
for label, value, alter in (
    ("a changed contract", bound, lambda project: append(project / contract.name, "\n")),
    ("a missing contract", base, lambda project: (project / contract.name).unlink()),
    ("a linked contract", base, lambda project: ((project / contract.name).unlink(), (project / contract.name).symlink_to(contract))),
):
    result = validate(value, alter)
    assert result.returncode == 1 and "ARTIFACT_MISMATCH: /api.openapi.json" in result.stderr, (label, result)
nested = change(base, ["registrations", "routes", 0, "contract", "path"], "/contracts/api.openapi.json")


def linked_parent(project):
    outside = Path(tempfile.mkdtemp(dir=work))
    (outside / contract.name).write_text("OUTSIDE")
    (project / "contracts").symlink_to(outside)


result = validate(nested, linked_parent)
assert result.returncode == 1 and "contracts is a symbolic link" in result.stderr, result
assert hashlib.sha256(b"OUTSIDE").hexdigest() not in result.stderr


def linked_manifest(project):
    outside = Path(tempfile.mkdtemp(dir=work)) / "other.json"
    outside.write_text('{"token": "OUTSIDE", "schemaVersion": "OUTSIDE"}')
    (project / "plugin.json").unlink()
    (project / "plugin.json").symlink_to(outside)


result = validate(base, linked_manifest)
assert result.returncode == 1 and "MANIFEST_UNAVAILABLE" in result.stderr, result
assert "OUTSIDE" not in result.stdout + result.stderr and "token" not in result.stderr, result
result = validate(base, lambda project: ((project / contract.name).unlink(), os.mkfifo(project / contract.name)))
assert result.returncode == 1 and "not a regular file" in result.stderr, result
result = validate(base, lambda project: (project / contract.name).write_text(" " * 1100000))
assert result.returncode == 0 and "larger than 1 MiB" in result.stderr, result
result = validate(base, lambda project: (project / contract.name).write_text("openapi: 3.1.0"))
assert result.returncode == 0 and "warning: /api.openapi.json is not valid JSON" in result.stderr, result
result = validate(change(base, ["settings"], None))
assert result.returncode == 1 and "SETTINGS_DECLARATION_REQUIRED: the manifest has no settings list" in result.stderr, result
result = validate(base)
assert result.returncode == 0 and "note: /main.js is a build output" in result.stderr and result.stdout.startswith("accepted: org.example.hello-world 0.1.0")
passed("changed, missing and linked contracts, a linked manifest and missing settings are refused; unfinished packages and YAML are not")

point = {"id": base["id"] + ".item-actions", "version": "1.0.0", "contract": {"path": "/point.json", "digest": "sha256:" + "0" * 64}}
hosted = change(base, ["registrations", "extensionPoints"], [point])
good = {"type": "object", "additionalProperties": False, "properties": {"id": {"type": "string", "maxLength": 36}}}
for schema, status in ((good, 0), ({**good, "additionalProperties": True}, 1), ({**good, "properties": {}}, 1), ([], 1)):
    result = validate(hosted, lambda project: (project / "point.json").write_text(json.dumps(schema)))
    assert result.returncode == status and ("CONTRACT_MISMATCH: /point.json" in result.stderr) == bool(status), (schema, result)
passed("an extension point contract outside the version 1 profile is refused")

# C-10: exit status.
for arguments, status in ((["--version"], 0), (["--help"], 0), ([], 2), (["plugin"], 2), (["sign"], 2),
                          (["plugin", "new"], 2), (["plugin", "new", "--template"], 2), (["plugin", "validate", "--key", "x"], 2),
                          (["plugin", "new", "--template", "a", "--template", "b"], 2), (["plugin", "validate", "/absent"], 1)):
    result = run(FP, *arguments)
    assert result.returncode == status and bool(result.stderr) == bool(status), (arguments, result)
passed("exit status is 0 for accepted, 1 for refused and 2 for wrong usage")
