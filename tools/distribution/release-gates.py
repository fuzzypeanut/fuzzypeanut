"""The committed record of a stable release, docs/releases/X.Y.Z.json (PRD 0095 R-14, R-15).

  release-gates.py RECORD
      Refuse the record unless every gate has passed on this candidate, each with evidence, and the owner approved it.
      Prints "CANDIDATE DIGEST VERSION" for release.sh promote.

G-5 also needs the output of the Office and presenter test at full load on this candidate, on both targets, in two files
beside the record: X.Y.Z-office-compose.txt and X.Y.Z-office-helm.txt (candidate.sh writes them).

It proves only that the record is complete. That the evidence is true is for the reviewers of the pull request that
adds it, and G-9 is the owner's own entry: no agent or workflow may write it.
"""
from datetime import date
import json
from pathlib import Path
import re
import sys

VERSION = re.compile(r"[1-9][0-9]*\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)")
CANDIDATE = re.compile(r"(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)-dev\.[1-9][0-9]*")
DIGEST = re.compile(r"sha256:[a-f0-9]{64}")
# The gates of PRD 0095. G-9 is the approval.
GATES = tuple(f"G-{number}" for number in range(1, 9))
APPROVAL = "G-9"
OUTCOMES = {gate: "passed" for gate in GATES} | {APPROVAL: "approved"}


def unique(pairs):
    # Of a repeated field, JSON readers keep the last: an open gate could hide behind a second, passed one.
    if len({name for name, _ in pairs}) != len(pairs):
        raise ValueError("a field is repeated")
    return dict(pairs)


def full_load(path, candidate, refuse):
    """The Office test does not run at full load on GitHub, so a green workflow there must not be taken for it."""
    for target in ("compose", "helm"):
        output = path.with_name(f"{path.stem}-office-{target}.txt")
        try:
            lines = output.read_text().splitlines()
        except (OSError, ValueError):
            refuse(f"G-5 needs the output of the full load on {target}, {output.name}")
        tested = f"CANDIDATE {candidate['version']} {candidate['digest']} on {target}: "
        named = [line for line in lines if line.startswith("CANDIDATE ")]
        if len(named) != 1 or not named[0].startswith(tested):
            refuse(f"{output.name} is not for this candidate")
        finished = [line for line in lines if line.startswith("PASS foundation application gates ")]
        passed = re.compile(rf"PASS foundation application gates on {target}, full load, (?=.*\boffice\b)(?=.*\bpresenter\b).*")
        if len(finished) != 1 or not passed.fullmatch(finished[0]) or "REDUCED LOAD" in "\n".join(lines):
            refuse(f"{output.name} does not show that the Office and presenter test passed at full load")
        if len([line for line in lines if re.fullmatch(r"REVISION [0-9a-f]{40}", line)]) != 1:
            refuse(f"{output.name} does not say which revision of the tests ran")
        if sum(line.startswith("MACHINE ") for line in lines) != 1:
            refuse(f"{output.name} does not say which machine ran the test")


def check(path):
    path = Path(path)
    try:
        record = json.loads(path.read_text(), object_pairs_hook=unique)
    except (OSError, ValueError) as error:
        raise SystemExit(f"{path.name} cannot be read: {error}") from None

    def refuse(reason):
        raise SystemExit(f"{path.name}: {reason}")

    if not isinstance(record, dict) or set(record) != {"schemaVersion", "version", "candidate", "gates"} or record["schemaVersion"] != 1:
        refuse("expected schemaVersion 1, version, candidate and gates")
    version, candidate, gates = record["version"], record["candidate"], record["gates"]
    if not VERSION.fullmatch(str(version)) or path.name != f"{version}.json":
        refuse("the file must be named after its stable version")
    if (not isinstance(candidate, dict) or set(candidate) != {"version", "digest"}
            or not CANDIDATE.fullmatch(str(candidate["version"])) or not DIGEST.fullmatch(str(candidate["digest"]))):
        refuse("candidate must name a development release and the digest of its suite.json")
    if not isinstance(gates, dict) or set(gates) != set(OUTCOMES):
        found = set(gates) if isinstance(gates, dict) else set()
        refuse(f"missing gates: {', '.join(sorted(set(OUTCOMES) - found)) or 'none'}; unknown: {', '.join(sorted(found - set(OUTCOMES))) or 'none'}")
    for name, expected in OUTCOMES.items():
        gate = gates[name]
        fields = {"outcome", "candidate", "evidence"} | ({"by", "date"} if name == APPROVAL else set())
        if not isinstance(gate, dict) or not fields <= set(gate) <= fields | {"note"}:
            refuse(f"{name} needs exactly {', '.join(sorted(fields))}, and may have a note")
        if gate["outcome"] != expected:
            refuse(f"{name} is {gate['outcome']}, not {expected}")
        if gate["candidate"] != candidate["digest"]:
            refuse(f"the evidence of {name} is for another candidate")
        links = gate["evidence"]
        if (not isinstance(links, list) or not links
                or not all(isinstance(link, str) and re.fullmatch(r"https://[^\s/]+/\S+", link) for link in links)):
            refuse(f"{name} needs at least one https evidence link")
    full_load(path, candidate, refuse)
    approval = gates[APPROVAL]
    try:
        approved = date.fromisoformat(approval["date"])
    except (TypeError, ValueError):
        refuse(f"{APPROVAL} needs the date of the approval, YYYY-MM-DD")
    if approved > date.today() or not isinstance(approval["by"], str) or not approval["by"].strip():
        refuse(f"{APPROVAL} needs who approved it, and a date that is not in the future")
    return candidate["version"], candidate["digest"], version


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit(__doc__)
    print(*check(sys.argv[1]))
