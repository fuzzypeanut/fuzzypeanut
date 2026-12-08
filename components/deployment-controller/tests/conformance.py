"""Verify the isolated template renderer with synthetic digest-bound plans."""
import copy
import json
from pathlib import Path
import subprocess


base = {
    "namespace": "fp-fence-test",
    "name": "workload-test",
    "image": "registry.example/workload@sha256:" + "d" * 64,
    "cpuMillis": 250,
    "memoryMiB": 64,
}


def render(target, workload, error=None):
    run = subprocess.run(["/app/fp-deployment-controller", "render-isolated", target],
                         input=json.dumps(workload), text=True, capture_output=True)
    assert run.returncode == int(error is not None), run
    assert run.stderr.strip() == (error or ""), run
    return json.loads(run.stdout) if not error else None


compose = render("compose", base)
service = compose["services"][base["name"]]
assert service["network_mode"] == "none"
assert service["image"] == base["image"]
assert service["read_only"] and service["cap_drop"] == ["ALL"]
assert service["cpus"] == "0.250" and service["mem_limit"] == "64m"
assert not {"ports", "volumes", "command", "privileged", "env_file"} & service.keys()
kubernetes = render("kubernetes", base)
network, deployment = kubernetes["items"]
assert network["spec"]["ingress"] == network["spec"]["egress"] == []
assert all(item["metadata"]["namespace"] == base["namespace"] for item in kubernetes["items"])
pod = deployment["spec"]["template"]["spec"]
assert not pod["automountServiceAccountToken"]
assert not {"hostNetwork", "hostPID", "volumes", "serviceAccountName"} & pod.keys()
assert pod["containers"][0]["image"] == base["image"]
assert pod["containers"][0]["resources"]["limits"] == {"cpu":"250m", "memory":"64Mi"}
assert not pod["containers"][0]["securityContext"]["allowPrivilegeEscalation"]
assert not {"ports", "command", "args", "env", "volumeMounts"} & pod["containers"][0].keys()
print("PASS digest pin, isolated templates, default-deny workload networking and runtime restrictions")
for field, value in [
    ("image", "registry.example/workload:latest"), ("image", "workload@sha256:" + "a" * 64),
    ("image", "registry.example:443/workload@sha256:" + "d" * 64),
    ("namespace", "default/../other"), ("name", "-illegal"), ("cpuMillis", 0),
    ("memoryMiB", 0), ("mounts", ["/:/host"]), ("privileged", True), ("ports", [80]),
    ("command", ["sh"]), ("serviceAccountName", "admin"),
]:
    for target in ("compose", "kubernetes"):
        requested = copy.deepcopy(base)
        requested[field] = value
        render(target, requested, error="INVALID_WORKLOAD")
print("PASS rejected tags, uncontrolled repository layouts, unsafe fields, and invalid resource limits")
Path("/results/compose.json").write_text(json.dumps(compose))
Path("/results/kubernetes.json").write_text(json.dumps(kubernetes))

from statistics import median
import time

samples = []
for _ in range(20):
    started = time.perf_counter()
    render("compose", base)
    samples.append((time.perf_counter() - started) * 1000)
print(f"MEASURE 20 isolated Compose renders median {median(samples):.2f} ms, maximum {max(samples):.2f} ms")
