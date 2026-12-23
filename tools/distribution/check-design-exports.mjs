// Run from a clean consumer directory containing the unpacked npm artifact.
import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'

const manifest = JSON.parse(readFileSync('package/package.json', 'utf8'))
assert.equal(manifest.name, '@fuzzypeanut/design-system')
assert.ok(Object.keys(manifest.exports).length)
for (const [name, target] of Object.entries(manifest.exports)) {
  assert.match(target, /^\.\/src\/[\w.-]+$/)
  const file = statSync('package/' + target)
  assert.ok(file.isFile() && file.size > 0, name)
}
