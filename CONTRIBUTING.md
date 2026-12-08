# Contributing to FuzzyPeanut

Thank you for your interest. FuzzyPeanut is a development preview of a complete rewrite, and production release is blocked.

## License and sign-off

FuzzyPeanut is licensed under the [Apache License 2.0](LICENSE). Contributions are accepted under the same license, using the [Developer Certificate of Origin 1.1](https://developercertificate.org/). There is no copyright assignment and no contributor license agreement.

Sign off every commit to certify that you wrote it or otherwise have the right to submit it under Apache-2.0:

```bash
git commit -s
```

This adds a `Signed-off-by: Your Name <you@example.com>` line, which must match the commit author. An automated DCO check runs on every pull request, and pull requests that contain commits without a matching sign-off cannot be merged. A second check keeps the [public history](docs/source-history.md#keeping-the-public-history-clean) free of unrelated root commits. Do not submit code copied from projects whose license is incompatible with Apache-2.0. Declare any third-party code and its license in the pull request.

## Before you start

- Read the [developer guide](docs/developer-guide.md), the [charter](CHARTER.md) and the PRD for the area you want to change, under [prds/](prds/README.md).
- For anything bigger than a small fix, open an issue first so the scope can be agreed.
- FuzzyPeanut builds **native** applications. Proposals to embed or wrap complete third-party end-user applications will not be accepted.

## Workflow

1. Create a branch from `main`. Use one branch per feature or PRD; a separate [Git worktree](docs/developer-guide.md#git-worktree-development) is recommended.
2. Run all tooling in containers. Do not require host compilers or language runtimes.
3. Keep commits focused and component-local. Put shared contract changes in their own commits.
4. Add or update tests, and run the component's suite. Put the exact commands and results in the pull request.
5. Update documentation and the PRD's traceability when behavior changes.
6. Sign off every commit (`git commit -s`) and open a pull request using the template.

## Requirements for a pull request

- **Tests that really exercise the change.** Use service tests against real PostgreSQL and browser tests for UI. Mocks must be clearly labelled and must not replace production behavior.
- **No unverified claims.** If a check was not run, say so.
- **No secrets.** Never commit credentials, keys, certificates, database dumps, private deployment state or real personal data. Use synthetic data (`example.test`).
- **Respect boundaries.** Do not import another component's internals or query another component's database. Use the published contracts.
- **Security and privacy.** Do not add new outbound network access, telemetry or external services without an explicit, reviewed requirement.
- **Dependency licenses.** New or upgraded dependencies must follow the [dependency licensing policy](docs/licenses/README.md#dependency-licensing-policy): permissive by default, with documented and approved exceptions. Regenerate the inventory with `bash docs/licenses/generate.sh`.
- **KISS.** Choose the simplest solution that meets the requirements. Every new dependency, container or abstraction must justify itself.
- **Accessibility.** Keep keyboard operation, focus management, accessible names and light and dark themes working.

## Planning

Public development milestones are tracked as GitHub milestones that follow [ROADMAP.md](ROADMAP.md). Issues are labelled by type and application area.

## Getting help

Ask questions and report problems through GitHub issues. The address `support@fuzzypeanut.org` is reserved for community support but is **not yet operational**.

## Reporting bugs

Use the bug report template. Include the commit, the environment, the exact steps and what you expected. Remove any personal data, credentials or tokens from logs and screenshots.

## Security issues

Do not open public issues for vulnerabilities. See [SECURITY.md](SECURITY.md).
