# Complete-suite installer

`suite.sh` installs and operates the complete native suite on Docker Compose or, with `FP_TARGET=helm`, on a single-node Kubernetes cluster, from a published release (the installer a release's `install.sh` unpacks) or from this source checkout. [INSTALL.md](../../INSTALL.md) is the user guide.

| File | Role |
| --- | --- |
| `suite.sh` | Entry point: install, start, stop, status, health, backup, restore, renew-enrollment, recover-administrator, reissue-certificates, mail-servers, files-external-storage, contacts-migration, contacts-migration-access, remove |
| `configure.py` | Writes the installation's private operator inputs: publisher key, database and storage credentials, policy, workload and egress approvals, sharing directory |
| `certificates.py` | Checks and renews certificates, the applications' too, under the existing CA and keys, and tells the administrative Gateway when they expire |
| `compose.yaml` | Compose overlay: locally built images, restart policy, configurable ports and bind address, object storage |
| `components.sh` | Fetches fp-auth (override `FP_COMPONENT_DIR_FP_AUTH`), Contacts, Files, Mail, Calendar, Documents, Spreadsheets and Presentations from their own repositories at the commits pinned in `compat/suite.json` (PRD 0052 R-6), or uses a contributor's checkout in `FP_COMPONENT_DIR_<APP>`. `suite.sh` and the release scripts build and package them from there, not from `components/` |
| `rust-build.awk` | Limits Rust jobs to `FP_CARGO_JOBS` (replacing a Dockerfile's own setting) and shares the Cargo caches between images |
| `official-release-stable.json` | The same for the stable channel (PRD 0095 R-4), whose releases are signed with keys of their own; placeholders until they exist. It is not part of a development installer |
| `official-release.json` | The official source URL, namespace and the public parts of the release keys (PRD 0040); placeholders until the owner's keys exist |
| `install.sh.in` | Template of each release's signed `install.sh` bootstrap, which verifies and unpacks the signed installer bundle, from the release URL or a mirror |
| `release.sh`, `release.py` | The release path (PRD 0040 increments 4 and 5): fetch, verify and load the installer's own release by digest (into Docker, and with `FP_TARGET=helm` also into the cluster node under each digest reference), the official local directory source and publisher trust, and `suite.sh mirror` |
| `kubernetes.sh` | The `FP_TARGET=helm` runtime: the suite chart, Secrets, operator Pods and node images, from a clone or a release |
| `RELEASE`, `ARCHITECTURES` | Only in a release bundle: its version, whose presence makes `suite.sh` take the release path, and the platforms it was built for |
| `tests/second-organization.sh` | Sourced by `qualify.sh`: a second organization inherits what the preview lists (PRD 0066 S-13) |
| `tests/organization-removal.sh` | INSTALL.md section 13 once as a whole, on Compose: two organizations with records in all seven applications, one removed, the other unchanged; run by hand |
| `tests/qualify.sh`, `tests/suite-browser.mjs` | Clean-host qualification run by `.github/workflows/installer.yml` |
| `tests/withhold.sh`, `tests/withhold-test.sh` | Keeps the one-time invitation that `install` and `recover-administrator` end with out of public CI logs; its test runs in `installer.yml` `preflight`. A command that hangs is stopped after `FP_WITHHOLD_SECONDS` (default 3600), before the job's own limit, so that its output is still printed |
| `tests/withhold-errors.mjs`, `tests/withhold-error-test.sh` | Loaded by `tests/browser.sh` before every browser script, also an older one of a pinned platform: removes typed values, invitations, cookies, credentials and passwords from what the script prints and from its uncaught error |
| `tests/application-permissions.sh`, `test-application-permissions.py` | Who gets which application permission, read from the signed packages: a new organization, what an update names, and `grant-administration`; run by `installer.yml` `preflight` |
| `tests/carried-access.sh` | An update to a release that replaces a permission (PRD 0102): what the plan shows, what is carried over before the first retirement, and what is left to an administrator; run by `installer.yml` `preflight` |
| `tests/contacts-migration.sh`, `test-contacts-migration.py` | Contacts' import inputs without an installation (PRD 0055): file validation, the chart's policy, the saved setting, the network and the approval of new inputs, run by `installer.yml` `preflight` |
| `tests/outside-access.sh`, `test-outside-access.py` | `outside-access` without an installation: validation of the calendar servers, the chart's policy, the saved settings and the networks, run by `installer.yml` `preflight` |
| `tests/outside-access-installed.sh` | The same on an installation, sourced by `qualify.sh` and `helm.sh`: subscriptions to a named and an unnamed server, restart, update (Helm) and restore |
| `tests/contacts-migration-update.sh`, `tests/contacts-import.mjs`, `tests/contacts-import-source.py` | The same on an installation, called by `tests/upgrade.sh` (Compose) and `tests/helm.sh`: refused and approved updates, access on and off, an import from a synthetic CardDAV server in the Shell, restore and rollback |
| `tests/accessibility.mjs`, `tests/accessibility-known.json` | The `accessibility` phase of `suite-browser.mjs` (PRD 0061): WCAG 2.2 A and AA rules of axe-core, keyboard, focus, 320-pixel reflow, forced colors and reduced motion in both Shells and all seven applications, with the visible focus in both themes. The list of known findings gives the largest number of elements per entry and can only shrink: a pull request that moves an application's pin to a commit with accessibility fixes removes the fixed entries in the same change, because the phase also fails on an entry that no longer occurs. It does not replace the owner's screen-reader review |
| `tests/release-smoke.sh`, `tests/serve-release.sh` | Release-installer qualification on Compose and, with `FP_TARGET=helm`, on Restricted K3s, run by `.github/workflows/release.yml` (`release-install`, `release-smoke`) |
| `tests/candidate.sh` | Sourced by `release-smoke.sh` when `FP_TEST_CANDIDATE` names the digest of a published `suite.json`: accessibility and shared-calendar CalDAV, optionally the Office tests, on that release's own images. At full load, which GitHub's runner cannot carry, it writes the output that gate G-5 needs ([how](../../docs/releases/README.md#the-office-test-at-full-load-g-5)). Run by `.github/workflows/candidate.yml`, only when started by hand |
| `tests/candidate-test.sh` | Without Docker: an `install.sh` that the candidate's `suite.json` does not name never runs |
| `tests/mail-server.sh` | The disposable mail server of the member phases, for `qualify.sh`, `helm.sh` and `candidate.sh` |
| `tests/replicas.sh`, `tests/replicas.py` | Revocation, recovery, replica loss and a restart of the node, with three replicas on a disposable K3s node (`installer.yml` `helm-replicas`) |
| `tests/replacement.sh` | Replacement of all seven applications by the releases of another checkout, on a disposable K3s node; run by hand |
| `tests/backup-consistent.sh` | `backup` and `restore` of stand-in services that write all the time, on Compose or K3s: the copies belong together, and no failure, signal or full disk leaves a service paused (`installer.yml` `backup`) |
| `tests/update-stops-first.sh` | Every command that stops the applications, on Compose and Kubernetes against stand-ins: the controllers stop first and run again before they are needed, also after a failure; no old controller beside a new Registry; no success while an application does not run (`installer.yml` `preflight`) |
| `tests/helm.sh`, `tests/k3s-node.sh` | Helm qualification from a clone on a disposable K3s node (`installer.yml` `helm`); `k3s-node.sh` starts the node for every K3s harness |
| `tests/foundation-applications.sh`, `.mjs` | PRD 0061 application gates on Compose or Restricted K3s: shared-calendar CalDAV writes, also run by `installer.yml` (`clean-install`, `helm`), and, only when `installer.yml` is started by hand (`clean-install`, `helm-replicas`), sustained Office collaboration, there at reduced load with two editors per application (`FP_SUSTAIN_EDITORS`) and by default with six members, and presenter and audience windows through reloads, a service restart and the end of the session ([record](../../docs/verification-prd-0061-application.md)). After a failed Office run, read `reloads` and `answersMs` of each editor, the processors used by servers and browsers, and the highest host load in `office/qualification.txt` of the job's evidence. The recorded passes had at most 14 page reloads over all three editors and a load of about 20 on 16 cores; overloaded hosts had more than 100 reloads. Many reloads and a load far above the number of cores mean that the runner was too small: the run proves nothing, so repeat it on a quiet, larger machine. Few reloads at a moderate load point to a defect. An edit `acknowledged by the server and gone` is a defect at any load. Never loosen the conditions to get a pass |

The release path verifies `suite.json` with `plan.sh` and records it with `fp.sh prepare`, described below.

## Inspect a published complete-suite candidate

The installer planning command uses Docker and opens and verifies the exact manifest bytes before interpreting them. Supply a release public key obtained through a separate trusted channel. This preview defines no official trust root and ships no public binary release.

```sh
bash tools/installer/plan.sh suite.json suite.sig release.pem amd64
```

Add `--channel development` or `--channel stable` after the architecture to refuse a release of any other channel. The release tools and the released installer always do. Exit status 3 means the signature is good but the release is refused for the reason printed.

The manifest contains a suite version and two platform maps. Each platform lists digest-pinned runtime images and the independently versioned signed Registry package digests. The output lists both the runtime references and the provider-first application activation order. Planning makes no changes to an installation. The [complete-suite PRD](../../prds/Todo/0051-installation-complete-suite.md) tracks the remaining deployment and qualification gates.

The same verified input can render an image-only JSON Compose override. Use
`--format compose-images` for the platform and `--format storage-images` for
the separate private object-storage project. These outputs contain no
credentials and leave network, port, hardening and persistent volume settings
to the existing templates. Initialization and deployment remain separate gates.

`bash tools/installer/fp.sh plan ...` is the same verify-and-plan entry point.
`status PROJECT` lists only that Compose project's containers, and
`diagnostics PROJECT` adds Docker resources and project volume names.
Diagnostics report host capacity. A measured full-suite workload on an
isolated 4 GiB deployment is still required to assess viability.

Use `mkdir -m 700 PATH` followed by
`bash tools/installer/fp.sh prepare suite.json suite.sig release.pem amd64 PATH`
to persist the verified plan and both Compose image overrides in that directory.
An identical rerun leaves the verified plan unchanged. A different release is
refused until an update procedure can preserve the installation's data. This
stage writes no credentials and starts no workload.

After `prepare`, `bash tools/installer/fp.sh initialize PATH` creates the local
CA, HTTPS material, one-time invitation and separate service and application
database credentials in the private runtime directory. It reuses the local
bootstrap credential generator and has no network access. A rerun retains the
existing material. The invitation becomes usable only after platform
initialization provisions it in Identity.

Run `bash tools/installer/fp.sh preflight suite.json suite.sig release.pem amd64 PACKAGE_DIRECTORY PUBLISHER_TRUST`
before applying a suite. The local bundle uses `<app>.json` and a shared
`blobs/` content store. The command compares every package to the prepared
suite after rechecking the release signature, checks native architecture and local image availability, and asks the
digest-pinned Registry to verify all seven packages offline. It reports missing
artifacts before creating infrastructure, starting services or invoking a build.
The verification requires the pinned installer Python image to be available locally.
