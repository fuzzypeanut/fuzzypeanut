"""Embed SDK versions from their package release metadata."""

import json
from pathlib import Path
import tomllib

print(json.dumps({
    "python": tomllib.loads(Path("python.toml").read_text())["project"]["version"],
    "rust": tomllib.loads(Path("rust.toml").read_text())["package"]["version"],
    "typescript": json.loads(Path("typescript.json").read_text())["version"],
}, sort_keys=True))
