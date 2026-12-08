# PRD 0000 verification evidence

## Environment

- `git status --short --branch` reported branch `prd/0000-platform-architecture` and a pre-existing untracked `fuzzypeanut-handoff.sh`.
- `docker info --format '{{.ServerVersion}}'` initially returned permission denied in the sandbox. Approved execution exited 0 and returned `29.1.3`.
- `docker compose version` exited 0 and returned `Docker Compose version 2.40.3+ds1-0ubuntu1`.
- `docker pull python:3.13.9-slim` exited 0 and resolved to digest `sha256:326df678c20c78d465db501563f3492d17c42a4afe33a1f2bf5406a1d56b0e86`.

## Reproduce structural checks

Run from the repository root on Linux amd64. Build dependencies were fetched by disposable containers. The equivalent single download command below uses the final hash lock. The wheel directory can then be supplied to an offline runner. Use a fresh task-specific directory if the path already exists.

```sh
mkdir -p /tmp/fuzzypeanut-prd0000-wheels
docker run --rm --platform linux/amd64 --user "$(id -u):$(id -g)" \
  --mount "type=bind,source=$PWD/contracts,target=/contracts,readonly" \
  --mount type=bind,source=/tmp/fuzzypeanut-prd0000-wheels,target=/wheels \
  python@sha256:326df678c20c78d465db501563f3492d17c42a4afe33a1f2bf5406a1d56b0e86 \
  python -m pip download --disable-pip-version-check --no-cache-dir --only-binary=:all: \
  --require-hashes -r /contracts/conformance/requirements.lock --dest /wheels
```

Exact offline verification command executed (substitute the absolute workspace path if needed).

```sh
docker run --rm --platform linux/amd64 --network none --read-only --tmpfs /tmp:rw,exec,nosuid,nodev --cap-drop ALL --security-opt no-new-privileges --user 65534:65534 --mount type=bind,source=$PWD/contracts,target=/contracts,readonly --mount type=bind,source=/tmp/fuzzypeanut-prd0000-wheels,target=/wheels,readonly python@sha256:326df678c20c78d465db501563f3492d17c42a4afe33a1f2bf5406a1d56b0e86 sh -ec 'python -m pip install --disable-pip-version-check --no-cache-dir --no-index --find-links=/wheels --require-hashes -r /contracts/conformance/requirements.lock --target /tmp/deps && PYTHONPATH=/tmp/deps python -B /contracts/conformance/validate.py'
```

Exit 0.

```text
PASS meta-schema plugin-manifest.schema.json
PASS accepted application
PASS accepted connector
PASS accepted ui-extension
PASS rejected no-runtime
PASS rejected missing-ts
PASS rejected ui-route
PASS rejected bad-semver
PASS rejected bad-range
PASS rejected invalid-path
PASS rejected bad-digest
PASS rejected self-trust
PASS rejected empty-methods
PASS rejected missing-health
PASS rejected unexpected-version
PASS structural eligibility of 15 registry vectors
PASS meta-schema foundation/v1.schema.json
PASS foundation resource
PASS foundation missing-owner
PASS foundation authorization
PASS foundation spoofed-principal
PASS foundation error
PASS foundation error-leak-field
PASS foundation operation
PASS foundation bad-state
PASS foundation audit
PASS foundation event
PASS foundation bad-verb
```

An initial run failed because noexec on the temporary mount blocked the validator's native dependency. The subsequent run loaded the validator and exposed an overly broad missing-runtime fixture. The fixture was adjusted to isolate the missing runtime, and the final offline run passed.

The fixtures validate structures and demonstrate specific rejection paths. Registry vector expectations are specified inputs for PRD 0003. No signature verification, graph resolution, grant enforcement, HTTP endpoints, SDK runtime or release behavior was executed.

The same offline command was rerun after owner-review changes. It exited 0 with the same PASS lines. Only documentation and policy wording changed during owner review; the structural and semantic-vector boundaries above still apply.
