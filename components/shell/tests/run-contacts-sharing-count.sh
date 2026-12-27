#!/usr/bin/env bash
# Use the Shell web stage and the pinned browser runner. Mount a component entry
# only in the temporary test container, leaving the built application intact.
set -euo pipefail
cd "$(dirname "$0")/../../.."
manifest=$(realpath "${1:?Supply the path to the standalone Contacts plugin.json}")
test -f "$manifest"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/site"
cat >"$work/fixture.ts" <<'TS'
import {mount} from 'svelte'
import Editor from './ManagedApplications.svelte'
mount(Editor,{target:document.getElementById('app')!,props:{organization:'org-fixture',level:'organization'}})
TS
docker run --rm --network none --user "$(id -u):$(id -g)" -e HOME=/tmp \
  -v "$work/fixture.ts:/work/components/shell/src/main.ts:ro" -v "$work/site:/out" \
  "${FP_TEST_WEB_IMAGE:-fp-0066-contacts-shell:local}" npm run build -- --configLoader runner --outDir /out
docker run --rm --network none -v "$work/site:/site:ro" -v "$manifest:/plugin.json:ro" \
  -v "$PWD/components/shell/tests/contacts-sharing-count.mjs:/fixture-test/count.mjs:ro" \
  --entrypoint node "${FP_TEST_BROWSER_IMAGE:-fp-0066-contacts-browser:local}" count.mjs
