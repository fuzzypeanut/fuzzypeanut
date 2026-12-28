# fp: the plugin developer command line

`fp` creates a plugin from a published template and checks a plugin's manifest and contract files with the Registry's own rules. It works offline and needs no Docker access, credentials or keys. Requirements, later slices and open decisions are in [PRD 0096](../../prds/Todo/0096-developer-cli.md).

## Build

From the repository root:

```sh
docker build -t fp-cli:local -f components/cli/Dockerfile .
docker create --name fp-cli fp-cli:local
docker cp fp-cli:/usr/local/bin/fp ~/.local/bin/fp
docker rm fp-cli
```

The result is one static binary for Linux AMD64.

## Create a plugin

Clone the template for your backend language once: [Rust](https://github.com/fuzzypeanut/plugin-template-rust), [TypeScript](https://github.com/fuzzypeanut/plugin-template-typescript) or [Python](https://github.com/fuzzypeanut/plugin-template-python). `fp` downloads nothing itself.

```sh
fp plugin new --template ../plugin-template-rust plugin_name="Team Notes" publisher=com.example github_owner=example
cd team-notes
fp plugin validate
```

The answers have the same names and defaults as in cookiecutter, and the result is the same. `fp plugin new` does not ask questions and does not run the template's hooks. It knows the hooks of the published templates and does their steps itself. If a template has other hooks, or uses more of Jinja than the published templates do, `fp` refuses it: use a newer `fp`, or cookiecutter.

## Check a plugin

`fp plugin validate [PATH]` takes a plugin directory or a manifest file. It prints the Registry's code, what the code means and, for a schema error, the JSON path:

```text
error: INVALID_MANIFEST: the manifest does not match the plugin manifest 1.0.0 schema
error:   /services/0/port: 80 is less than the minimum of 1024
```

- **error**: the Registry would refuse this. Exit status 1.
- **warning**: accepted today, but look at it before a release.
- **note**: not checked yet, such as a digest that packaging fills in.

Accepted does not mean installable. The Registry also checks the signature, publisher trust, images and grants of a finished package.

## How it stays equal to the Registry

`src/main.rs` compiles `manifest.rs`, `strict_json.rs`, `validation.rs` and `version.rs` from `components/registry/src`. There is no second copy of a rule. When you add a refusal code there, explain it in `src/check.rs`; a unit test fails until you do.

## Tests

```sh
bash components/cli/tests/run.sh
```

This compares the built binary with the Registry binary and with cookiecutter 2.6.0, using the template commits in `tests/templates.txt`. When a template's hooks change, or it needs another tag or filter, update `src/scaffold.rs` and the commit in `tests/templates.txt` together.
