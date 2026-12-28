# Security policy

## Status

FuzzyPeanut is a **development preview**. Production release is blocked, and security qualification is incomplete. Do not expose an installation to untrusted networks, and do not use it for real email or sensitive data.

## Supported versions

There are no supported releases yet. Security fixes are applied to `main`.

From the first stable release, 1.0.0, on:

| Version | Security fixes |
| --- | --- |
| The latest stable release | Yes, as a new stable release |
| Any earlier stable release | No. Update to the latest one with `suite.sh update` |
| Development releases (`-dev.N`) | No. They are for testing only |

Stable releases support Linux AMD64 (x86-64) only until [#246](https://github.com/fuzzypeanut/fuzzypeanut/issues/246) ends.

## Reporting a vulnerability

Please report vulnerabilities **privately** through GitHub's [private vulnerability reporting](https://github.com/fuzzypeanut/fuzzypeanut/security/advisories/new) for this repository. Do not open public issues, discussions or pull requests for security problems.

Include:

- the affected component and commit;
- the steps to reproduce, or a proof of concept that uses synthetic data only;
- the impact as you understand it.

You will receive an acknowledgement, and coordinated disclosure will be agreed with you.

The address `security@fuzzypeanut.org` is reserved for disclosures but is **not yet operational**. Use GitHub private vulnerability reporting until this policy announces that the mailbox works. Do not test against installations or accounts you do not own.

## Scope

All code in this repository is in scope. The retired repositories of the earlier design (`shell`, `sdk`, `auth`, `deploy` and `module-*`) receive no fixes.

## Design principles

The security model is described in [docs/security.md](docs/security.md). In summary: separate trust for each service, authorization of every request against current permissions, signed and fenced application packages, operator-approved outbound access, a single HTTPS ingress, and no telemetry.
