# Public styling pilot verification

[Comparison gallery](index.html) · [Public contract](../../../components/design-system/README.md) · [Acceptance and theme plan](../../../prds/Todo/0020-public-styling.md)

Baseline `f29e281`. The Shell and existing design-system package own the CSS. The Documents pilot changes its library container, header and toolbar use of public classes. Editor code is outside the pilot.

| Check | Scope |
| --- | --- |
| Shell type check and production build | Docker, pinned toolchain. Zero type errors. Existing authenticator canvas accessibility warning remains. |
| Signed application and authenticated catalog | Disposable Compose PostgreSQL, Dex and current Identity, Authorization, Registry, Gateway and Audit. Browser opens a signed synthetic module containing the standalone framework-free example. It filters and adds in-memory briefs, qualifies authorized artifact delivery, rejects another organization's module access and observes teardown on withdrawal. The signed fixture retains existing Shell lifecycle and auth tests. |
| Catalog comparison | Chromium compares computed HTML/Svelte styles, theme and density behavior, sample actions and viewport overflow at 320, 390, 768, 1440 and 1920 CSS pixels. Local previews leave the Shell appearance untouched. |
| Documents pilot | Docker build of the native module and offline Chromium with synthetic read-only session, catalog and library responses. Grid, search and theme switching passed at all five widths. This run did not qualify a signed Documents upgrade or storage/workload behavior. |
| Outstanding release checks | Production release, restricted K3s parity for this pilot, manual assistive-technology review, stable public package publication, wider first-party adoption and persistent theme preferences. |

## Reproduction

Run from the repository root. Image tags below refer to disposable builds; the existing local baseline images are inputs only.

```sh
docker build --pull=false -f components/shell/Dockerfile \
  --build-arg FP_GATEWAY_IMAGE=fuzzypeanut-shell:owner-dev \
  -t fp-public-styling-shell:contrast .
docker build --pull=false -f components/shell/tests/Dockerfile \
  -t fp-public-styling-browser:contrast components/shell
FP_TEST_PUBLIC_STYLING=1 \
FP_TEST_SHELL_IMAGE=fp-public-styling-shell:contrast \
FP_TEST_BROWSER_IMAGE=fp-public-styling-browser:contrast \
FP_TEST_AUTH_IMAGE=fuzzypeanut-fp-auth:owner-dev \
FP_TEST_IDENTITY_IMAGE=fuzzypeanut-identity:owner-dev \
FP_TEST_AUTHORIZATION_IMAGE=fuzzypeanut-authorization:owner-dev \
FP_TEST_REGISTRY_IMAGE=fuzzypeanut-registry:owner-dev \
FP_TEST_AUDIT_IMAGE=fuzzypeanut-audit:owner-dev \
FP_TEST_SCREENSHOTS_DIR=/tmp/fp-public-styling-contrast-screenshots \
bash components/shell/tests/run-browser.sh
docker build --pull=false -f components/documents/Web.Dockerfile \
  -t fp-public-styling-documents:pilot components/documents
```

Copy the Shell image's `/usr/share/fuzzypeanut/shell` and the Documents image's `/dist` into read-only bind mounts at `/shell` and `/docs` respectively. Run [the Documents Chromium script](documents-visual.mjs) in the browser image with `--network none`, its path mounted at `/verify.mjs`, an output directory at `/evidence`, and `--entrypoint node … /verify.mjs`. The script expressly intercepts approved synthetic routes and rejects every write or unrelated origin. Signed Compose uses the established Shell fixture with disposable authorities and no persistent owner-dev state.
