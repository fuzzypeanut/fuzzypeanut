"""The record of a stable release (PRD 0095 R-14, A-6). Needs only Python 3.11: python -B tools/distribution/tests/gates.py"""
import copy
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("gates", Path(__file__).resolve().parents[1] / "release-gates.py")
gates = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gates)
DIGEST, OTHER = "sha256:" + "a" * 64, "sha256:" + "b" * 64


def complete():
    passed = {"outcome": "passed", "candidate": DIGEST, "evidence": ["https://example.org/run/1"]}
    return {"schemaVersion": 1, "version": "1.0.0", "candidate": {"version": "0.1.0-dev.7", "digest": DIGEST},
            "gates": {name: copy.deepcopy(passed) for name in gates.GATES}
            | {"G-9": {**passed, "outcome": "approved", "by": "the owner", "date": "2026-01-01"}}}


class Record(unittest.TestCase):
    def check(self, record, name="1.0.0.json"):
        with tempfile.TemporaryDirectory() as work:
            path = Path(work) / name
            path.write_text(record if isinstance(record, str) else json.dumps(record))
            return gates.check(path)

    def refused(self, message, change, name="1.0.0.json"):
        record = complete()
        record = change(record) or record
        with self.assertRaises(SystemExit) as error:
            self.check(record, name)
        self.assertIn(message, str(error.exception))

    def test_a_complete_record_names_the_promotion(self):
        self.assertEqual(self.check(complete()), ("0.1.0-dev.7", DIGEST, "1.0.0"))
        record = complete()
        record["gates"]["G-2"]["note"] = "one reviewed exception"
        self.check(record)

    def test_every_gate_is_needed_and_passed(self):
        for name in gates.OUTCOMES:
            self.refused(f"missing gates: {name};", lambda record: record["gates"].pop(name) and None)
            for outcome in ("open", "failed", "", None):
                self.refused(f"{name} is", lambda record: record["gates"][name].update(outcome=outcome))
            self.refused(f"the evidence of {name} is for another candidate", lambda record: record["gates"][name].update(candidate=OTHER))
            for links in ([], ["see the wiki"], ["http://example.org/a"], "https://example.org/a", [None]):
                self.refused(f"{name} needs at least one https", lambda record: record["gates"][name].update(evidence=links))
        self.refused("unknown: G-10", lambda record: record["gates"].update({"G-10": record["gates"]["G-1"]}))
        # A passed engineering gate is no approval, and the reverse.
        self.refused("G-9 is passed, not approved", lambda record: record["gates"]["G-9"].update(outcome="passed"))

    def test_the_approval_names_who_and_when(self):
        self.refused("G-9 needs exactly", lambda record: record["gates"]["G-9"].pop("by") and None)
        self.refused("G-9 needs who", lambda record: record["gates"]["G-9"].update(by=" "))
        self.refused("G-9 needs the date", lambda record: record["gates"]["G-9"].update(date="soon"))
        self.refused("G-9 needs who", lambda record: record["gates"]["G-9"].update(date="9999-01-01"))

    def test_the_record_names_one_release_and_one_candidate(self):
        self.refused("named after its stable version", lambda record: None, "1.0.1.json")
        self.refused("named after its stable version", lambda record: record.update(version="1.0.0-dev.7"), "1.0.0-dev.7.json")
        self.refused("candidate must name", lambda record: record["candidate"].update(version="1.0.0"))
        self.refused("candidate must name", lambda record: record["candidate"].update(digest="latest"))
        self.refused("expected schemaVersion", lambda record: record.update(extra=1))

    def test_a_repeated_field_cannot_hide_an_open_gate(self):
        text = json.dumps(complete())
        self.refused("a field is repeated", lambda record: text.replace('"G-1": ', '"G-1": {"outcome": "open"}, "G-1": ', 1))
        self.refused("cannot be read", lambda record: "{")


if __name__ == "__main__":
    unittest.main()
