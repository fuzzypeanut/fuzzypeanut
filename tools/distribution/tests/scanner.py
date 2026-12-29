"""The image that scans every release is chosen by a reviewed commit, never by a repository variable (scanner.sh).

Reads files only. history.yml runs it for every pull request, because any workflow could bring a variable back."""
from pathlib import Path
import re
import unittest

REPOSITORY = Path(__file__).resolve().parents[3]
TOOLS = REPOSITORY / "tools/distribution"
WORKFLOWS = [path for path in sorted((REPOSITORY / ".github").rglob("*")) if path.suffix in {".yml", ".yaml"}]


class Scanner(unittest.TestCase):
    def test_workflows_read_only_switches_from_repository_variables(self):
        self.assertTrue(WORKFLOWS)
        for path in WORKFLOWS:
            # GitHub's names ignore case. Bracket access counts too, and the whole context leaves no name, which is
            # refused as well.
            used = {name.upper() for name in re.findall(r"\bvars\b[^A-Za-z_]*([A-Za-z0-9_]*)",
                                                        re.sub(r"(?m)#.*$", "", path.read_text()), re.IGNORECASE)}
            self.assertLessEqual(used, {"FP_RELEASE_ENABLED", "FP_STABLE_ENABLED"}, path.name)

    def test_the_scanner_is_named_in_one_place(self):
        digest = re.search(r"(?m)^trivy_image=aquasec/trivy@(sha256:[a-f0-9]{64})$", (TOOLS / "scanner.sh").read_text())[1]
        named = {path.name: re.findall(r"trivy@(sha256:[a-f0-9]{64})", path.read_text())
                 for path in WORKFLOWS + [path for path in TOOLS.iterdir() if path.is_file()]}
        # The pinned tools of plugin-candidate.yml still expect the scanner in the environment.
        self.assertEqual({name: found for name, found in named.items() if found},
                         {"scanner.sh": [digest], "plugin-candidate.yml": [digest]})


if __name__ == "__main__":
    unittest.main()
