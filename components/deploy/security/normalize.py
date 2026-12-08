"""Normalize High and Critical Grype matches without altering the source reports."""
import argparse
import gzip
import hashlib
import json
from collections import defaultdict
from pathlib import Path

SEVERITIES = {"High": 1, "Critical": 2}
BOOKWORM = "sha256:e742a2668255221388004f3a42b6150a2103f5054ab3a4a93ae9e4f01e551c35"
COLLECTOR_CORE = "sha256:6ed874ea083d67a3085acfc75343f2ad11d9abe6006d7ea4a16e2dba9af14e49"
COLLECTOR_CORE_156 = "sha256:0beba82d63792511591522a8d582904b9a8ae81710357bfcab731607b8b0ffe2"


def encoded(document):
    return (json.dumps(document, sort_keys=True, separators=(",", ":")) + "\n").encode()


def canonical_id(ids):
    priority = ("CVE-", "GHSA-", "GO-")
    return min(ids, key=lambda item: (next(
        (i for i, prefix in enumerate(priority) if item.startswith(prefix)), len(priority)
    ), item))


def advisory_record(advisory):
    return {key: advisory[key] for key in (
        "id", "namespace", "dataSource", "severity", "cvss", "fix", "urls", "advisories"
    ) if key in advisory}


def normalize(report, filename):
    # Use explicit advisory relationships only. Scope connected components to
    # the affected package/version so distinct packages remain distinct.
    by_package = defaultdict(list)
    for index, match in enumerate(report["matches"]):
        if match["vulnerability"]["severity"] in SEVERITIES:
            package = match["artifact"]
            key = tuple(package.get(k) or "" for k in ("type", "name", "version", "purl"))
            by_package[key].append((index, match))

    for package, matches in sorted(by_package.items()):
        groups = []
        for index, match in matches:
            advisories = [match["vulnerability"], *match.get("relatedVulnerabilities", [])]
            ids = {record["id"] for record in advisories}
            overlap = [group for group in groups if ids & group["ids"]]
            rows = [(index, match)]
            for group in overlap:
                ids.update(group["ids"])
                rows.extend(group["rows"])
                groups.remove(group)
            groups.append({"ids": ids, "rows": rows})
        for group in sorted(groups, key=lambda item: canonical_id(item["ids"])):
            rows = sorted(group["rows"])
            primary = canonical_id(group["ids"])
            sources = set()
            observations = []
            fixes = set()
            for index, match in rows:
                advisory = match["vulnerability"]
                fixes.update(advisory.get("fix", {}).get("versions", []))
                for evidence in [advisory, *match.get("relatedVulnerabilities", [])]:
                    sources.add(encoded(advisory_record(evidence)))
                observations.append({
                    "reportIndex": index,
                    "scannerAdvisory": advisory["id"],
                    "matching": match["matchDetails"],
                    "artifactId": match["artifact"]["id"],
                    "locations": match["artifact"].get("locations") or [],
                })
            yield {
                "id": primary,
                "aliases": sorted(group["ids"] - {primary}),
                "package": dict(zip(("type", "name", "version", "purl"), package)),
                "severity": max((row["vulnerability"]["severity"] for _, row in rows),
                                key=SEVERITIES.get),
                "fixedVersionsReportedByScanner": sorted(fixes),
                "advisories": [json.loads(item) for item in sorted(sources)],
                "observations": observations,
                "sourceReport": filename,
                "vendorApplicability": "unverified; see vendor advisory links and match namespace",
                "runtimeExposure": "unverified; package locations identify inventory evidence, not reachable code",
                "disposition": "unresolved",
                "proposedAction": (
                    "Check vendor applicability and test a maintained fixed image"
                    if fixes else "Check vendor applicability and monitor maintained images for fixes"
                ),
                "riskAccepted": False,
                "remainingUncertainty": "Vendor affected range, patched/backported status and runtime reachability require review",
            }


def review(digest, finding):
    package = finding["package"]
    if (digest == BOOKWORM and finding["id"] == "CVE-2026-5450"
            and package["name"] in {"libc-bin", "libc-l10n", "libc6", "locales"}
            and package["version"] == "2.36-9+deb12u14"):
        finding.update(
            disposition="confirmed",
            vendorApplicability="Debian lists this installed Bookworm glibc source version as vulnerable.",
            runtimeExposure="glibc is part of the process environment. Reachability of the affected scanf path is unverified.",
            proposedAction="Qualify the maintained Debian Trixie image with patched glibc and test collation and restart behavior.",
            supportingEvidence=["https://security-tracker.debian.org/tracker/CVE-2026-5450"],
        )
    if digest in {COLLECTOR_CORE, COLLECTOR_CORE_156} and finding["id"] == "CVE-2026-78663":
        finding.update(
            disposition="confirmed",
            vendorApplicability="Go advisory lists the installed stdlib and x/net versions in affected ranges.",
            runtimeExposure="OTLP/gRPC uses HTTP/2. Verify the linked affected implementation and symbol reachability.",
            proposedAction="Qualify an official Core build with patched Go and x/net and rerun TLS/OTLP tests.",
            supportingEvidence=["https://pkg.go.dev/vuln/GO-2026-6612"],
        )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--images", type=Path, default=Path(__file__).with_name("scan-images.json"))
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    inventory = []
    image_pins = json.loads(args.images.read_text())
    for source in sorted(args.input.glob("*.grype.json")):
        content = source.read_bytes()
        report = json.loads(content)
        name = source.name.removesuffix(".grype.json")
        logical_name = name.removeprefix("fuzzypeanut-prd0001-")
        pin = image_pins[logical_name]
        if not isinstance(report.get("matches"), list):
            raise ValueError(f"Missing matches in {source}")
        findings = list(normalize(report, source.name))
        for finding in findings:
            review(pin.split("@", 1)[1], finding)
        counts = {severity: sum(m["vulnerability"]["severity"] == severity
                                for m in report["matches"]) for severity in SEVERITIES}
        assert sum(len(f["observations"]) for f in findings) == sum(counts.values())
        spdx = args.input / (name + ".spdx.json")
        spdx_document = json.loads(spdx.read_bytes())
        hashes = {}
        for path in (source, spdx):
            raw = path.read_bytes()
            hashes[path.name] = hashlib.sha256(raw).hexdigest()
            (args.output / (path.name + ".gz")).write_bytes(gzip.compress(raw, mtime=0))
        inventory.append({
            "name": logical_name,
            "image": pin,
            "digest": pin.split("@", 1)[1],
            "scannerSource": report["source"],
            "spdxPackageCount": len(spdx_document["packages"]),
            "scanner": report["descriptor"],
            "unfilteredSourceHashes": hashes,
            "rawHighCritical": counts,
            "normalizedHighCritical": {s: sum(f["severity"] == s for f in findings)
                                       for s in SEVERITIES},
            "findings": findings,
        })
    if not inventory:
        raise ValueError("No scan reports")
    (args.output / "vulnerabilities.json.gz").write_bytes(
        gzip.compress(encoded({"schemaVersion": 1, "images": inventory}), mtime=0)
    )
    for image in inventory:
        print(image["name"], image["rawHighCritical"], image["normalizedHighCritical"])


if __name__ == "__main__":
    main()
