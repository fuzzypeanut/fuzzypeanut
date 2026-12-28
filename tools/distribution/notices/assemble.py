"""Assembles one artifact's license notice bundle and enforces the approved-license policy (PRD 0061 N-1 to N-5).

Usage: python3 -I assemble.py --artifact NAME --policy about.toml INPUT OUTPUT

INPUT holds what notices.sh collected. For a Rust binary: cargo-about.json, cargo-tree.txt, the Rust standard
library notice and the musl package copyright. For a frontend bundle: npm-modules.json (the packages rendered into
the bundle) and npm-licenses.json (license-checker-rseidelsohn output for exactly those packages).
OUTPUT receives LICENSE, NOTICE, THIRD-PARTY-NOTICES.txt, the toolchain notices and components.cdx.json, a
CycloneDX inventory of the same third-party components for the image SBOM. For a frontend it also receives
FRONTEND-NOTICES.txt, the notices of the module alone, which module-notices.py puts inside a signed package's module.
The script fails, and writes nothing, when a component's license is undeclared or outside the policy, when a
component has no license file, or when the notice graph differs from the compiled graph.
"""
import argparse
import json
import re
import shutil
import sys
import tomllib
from pathlib import Path
from urllib.parse import quote

RULE = "-" * 78


def satisfies(expression, accepted):
    """True when one choice of options in the SPDX expression uses only accepted licenses."""
    text = re.sub(r"SEE LICENSE IN \S+", "LicenseRef-see-file", expression or "")
    tokens = [t.upper() if t.upper() in ("AND", "OR", "WITH") else t
              for t in re.findall(r"\(|\)|[^\s()]+", text.replace("/", " OR "))]
    position = 0

    def take():
        nonlocal position
        if position == len(tokens):
            raise ValueError(f"incomplete license expression {expression!r}")
        position += 1
        return tokens[position - 1]

    def peek():
        return tokens[position] if position < len(tokens) else None

    def atom():
        token = take()
        if token == "(":
            value = any_of()
            if take() != ")":
                raise ValueError(f"unbalanced license expression {expression!r}")
            return value
        if peek() == "WITH":
            take()
            token += " WITH " + take()
        return token in accepted

    def all_of():
        value = atom()
        while peek() == "AND":
            take()
            value = atom() and value
        return value

    def any_of():
        value = all_of()
        while peek() == "OR":
            take()
            value = all_of() or value
        return value

    if not tokens:
        return False
    result = any_of()
    if position != len(tokens):
        raise ValueError(f"unexpected token in license expression {expression!r}")
    return result


def purl(kind, name, version):
    return f"pkg:{kind}/{quote(name, safe='/')}@{quote(version, safe='')}"


def notice_files(directory):
    return sorted(p for p in Path(directory).iterdir() if p.is_file() and re.match(r"notice", p.name, re.I))


def section(title, used_by, text):
    return f"{RULE}\n{title}\nUsed by: {', '.join(used_by)}\n{RULE}\n\n{text.strip()}\n\n"


def rust(inputs, policy, errors):
    about = json.loads((inputs / "cargo-about.json").read_text())
    crates = {(c["package"]["name"], c["package"]["version"]): c for c in about["crates"]
              if c["package"]["source"] is not None}
    compiled = set()
    for line in (inputs / "cargo-tree.txt").read_text().splitlines():
        fields = line.split()
        if len(fields) >= 2 and "(/" not in line:
            compiled.add((fields[0], fields[1].removeprefix("v")))
    for name, version in sorted(compiled - set(crates)):
        errors.append(f"crate {name} {version} is compiled but has no notice")
    for name, version in sorted(set(crates) - compiled):
        errors.append(f"crate {name} {version} has a notice but is not compiled for this target")
    components, texts, mpl = [], [], []
    for (name, version), crate in sorted(crates.items()):
        declared = crate["package"]["license"] or crate["license"]
        components.append({"type": "library", "name": name, "version": version,
                           "purl": purl("cargo", name, version), "licenses": [{"expression": declared}]})
        if "MPL" in declared and not satisfies(declared, policy["accepted"]):
            mpl.append(f"  {name} {version}: https://crates.io/crates/{name}/{version}"
                       + (f" ({crate['package']['repository']})" if crate["package"].get("repository") else ""))
        for notice in notice_files(Path(crate["package"]["manifest_path"]).parent):
            texts.append(section(f"NOTICE of {name} {version} ({notice.name})", [f"{name} {version}"],
                                 notice.read_text(errors="replace")))
    for license in about["licenses"]:
        users = sorted({f"{u['crate']['name']} {u['crate']['version']}" for u in license["used_by"]
                        if (u["crate"]["name"], u["crate"]["version"]) in crates})
        if users:
            texts.append(section(f"{license['name']} ({license['id']})", users, license["text"]))
    rustc = (inputs / "rustc-version.txt").read_text().split()[1]
    musl = (inputs / "musl-version.txt").read_text().strip()
    components += [
        {"type": "library", "name": "rust-std", "version": rustc, "purl": purl("generic", "rust-std", rustc),
         "licenses": [{"expression": "MIT OR Apache-2.0"}]},
        {"type": "library", "name": "musl", "version": musl, "purl": purl("generic", "musl", musl),
         "licenses": [{"expression": "MIT"}]},
    ]
    toolchain = (f"The Rust standard library {rustc} (MIT OR Apache-2.0) is statically linked; its notices, including\n"
                 "the crates it is built from, are in rust-std-COPYRIGHT.html.\n"
                 f"musl libc {musl} (MIT) is statically linked; its copyright file is musl-copyright.txt.\n"
                 "Mozilla root certificates are compiled in through the webpki-roots crate listed below.\n")
    return components, texts, mpl, toolchain


def standard_text(inputs, declared, manifest, accepted):
    """The SPDX standard text of the accepted option of a package that ships no license file, with its author."""
    options = [o.strip("() ") for o in re.split(r"\s+OR\s+", declared)]
    chosen = next((o for o in options if o in accepted), None)
    source = inputs / "spdx" / f"{chosen}.json"
    if chosen is None or not source.is_file():
        return None
    author = manifest.get("author")
    author = author.get("name") if isinstance(author, dict) else author
    return (f"The package ships no license file. It declares {declared} in package.json"
            + (f"; its author is {author}" if author else "") + f". The SPDX standard text of {chosen} follows.\n\n"
            + json.loads(source.read_text())["licenseText"])


def npm(inputs, policy, errors):
    modules = json.loads((inputs / "npm-modules.json").read_text())
    checked = json.loads((inputs / "npm-licenses.json").read_text())
    components, grouped, notices, seen = [], {}, [], set()
    for module in modules:
        name, version = module["name"], module["version"]
        key = f"{name}@{version}"
        if key in seen:
            continue
        seen.add(key)
        manifest = json.loads((Path(module["path"]) / "package.json").read_text())
        declared = manifest.get("license")
        if isinstance(declared, dict):
            declared = declared.get("type")
        found = checked.get(key, {})
        if not declared:
            guess = found.get("licenses")
            declared = guess if isinstance(guess, str) and not guess.endswith("*") and guess != "UNKNOWN" else None
        if not declared:
            errors.append(f"npm package {key} declares no license")
            continue
        try:
            approved = satisfies(declared, policy["accepted"])
        except ValueError as problem:
            errors.append(f"npm package {key}: {problem}")
            continue
        if not approved:
            errors.append(f"npm package {key} is licensed {declared}, which is outside the approved policy")
            continue
        license_file = found.get("licenseFile")
        if license_file and not Path(license_file).name.lower().startswith("readme"):
            text = Path(license_file).read_text(errors="replace")
        else:
            text = standard_text(inputs, declared, manifest, policy["accepted"])
            if text is None:
                errors.append(f"npm package {key} ({declared}) ships no license file")
                continue
        components.append({"type": "library", "name": name, "version": version, "purl": purl("npm", name, version),
                           "licenses": [{"expression": declared}]})
        if module.get("embeddedIn"):
            components[-1]["description"] = f"embedded in the pre-built bundle of {module['embeddedIn']}"
        grouped.setdefault(text.strip(), (set(), []))
        grouped[text.strip()][0].add(declared)
        grouped[text.strip()][1].append(f"{name} {version}")
        for notice in notice_files(module["path"]):
            notices.append(section(f"NOTICE of {name} {version} ({notice.name})", [f"{name} {version}"],
                                   notice.read_text(errors="replace")))
    texts = [section(" / ".join(sorted(names)), sorted(users), text) for text, (names, users) in grouped.items()]
    return components, texts + notices


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--artifact", required=True)
    parser.add_argument("--policy", type=Path, required=True)
    parser.add_argument("inputs", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    policy = tomllib.loads(args.policy.read_text())
    policy["accepted"] = set(policy["accepted"])
    errors, components, texts, mpl, toolchain, module = [], [], [], [], "", None
    if (args.inputs / "cargo-about.json").exists():
        c, t, m, toolchain = rust(args.inputs, policy, errors)
        components, texts, mpl = components + c, texts + t, mpl + m
    if (args.inputs / "npm-modules.json").exists():
        module, module_texts = npm(args.inputs, policy, errors)
        components, texts = components + module, texts + module_texts
    if errors:
        print(f"Notice bundle for {args.artifact} refused:", *errors, sep="\n  ", file=sys.stderr)
        sys.exit(1)

    out = args.output
    shutil.copyfile("/LICENSE", out / "LICENSE")
    shutil.copyfile("/NOTICE", out / "NOTICE")
    if toolchain:
        shutil.copyfile(args.inputs / "rust-COPYRIGHT-library.html", out / "rust-std-COPYRIGHT.html")
        shutil.copyfile(args.inputs / "musl-copyright.txt", out / "musl-copyright.txt")
    def listed(items):
        return f"Components ({len(items)})\n\n" + "\n".join(
            f"  {c['name']} {c['version']}  {c['licenses'][0]['expression']}"
            + (f"  ({c['description']})" if "description" in c else "") for c in items)

    head = (f"Third-party software in the FuzzyPeanut {args.artifact} artifact\n\n"
            "FuzzyPeanut is licensed under the Apache License 2.0 (LICENSE, NOTICE). This artifact contains the\n"
            "third-party components below, each under its own license. Their license texts and notices follow.\n"
            "Generated by tools/distribution/notices.sh from the locked dependency graph of the build.\n"
            "A component offered under several licenses is used under the approved option among them.\n\n"
            + toolchain + f"\n{listed(components)}\n\n")
    if mpl:
        head += ("Mozilla Public License 2.0 components\n\n"
                 "These components are used unmodified under MPL-2.0. Their source code is available at:\n"
                 + "\n".join(mpl) + "\n\n")
    (out / "THIRD-PARTY-NOTICES.txt").write_text(head + "License texts and notices\n\n" + "".join(texts))
    if module is not None:
        (out / "FRONTEND-NOTICES.txt").write_text(
            f"FuzzyPeanut {args.artifact} frontend module\n\n{Path('/NOTICE').read_text().strip()}\n\n"
            "This module contains the third-party components below, each under its own license. A component offered\n"
            f"under several licenses is used under the approved option among them.\n\n{listed(module)}\n\n"
            "License texts and notices\n\n" + section("FuzzyPeanut (Apache-2.0)", [f"FuzzyPeanut {args.artifact}"],
                                                       Path("/LICENSE").read_text()) + "".join(module_texts))
    (out / "components.cdx.json").write_text(json.dumps(
        {"bomFormat": "CycloneDX", "specVersion": "1.5", "version": 1, "components": components}, indent=1) + "\n")
    print(f"{args.artifact}: {len(components)} components, notice bundle written")


if __name__ == "__main__":
    main()
