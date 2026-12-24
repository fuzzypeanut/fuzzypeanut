import test from 'node:test'
import assert from 'node:assert/strict'
import { defaultTheme, ocean, parseTheme, resolveTheme, themeFromJson } from '../src/theme.ts'

test('portable palette round-trips and rejects executable, external and inaccessible values', () => {
  assert.deepEqual(themeFromJson(JSON.stringify(ocean)), ocean)
  for (const invalid of [
    {...ocean, css:'body{color:red}'},
    {...ocean, font:'url(https://example.invalid/font)'},
    {...ocean, light:{accent:'url(https://example.invalid/image)',onAccent:'#ffffff'}},
    {...ocean, dark:{accent:'#182329',onAccent:'#111b20'}},
    {...ocean, schemaVersion:2},
  ]) assert.throws(() => parseTheme(invalid))
  assert.throws(() => themeFromJson(' '.repeat(4097)))
})

test('theme resolver uses built-ins and enforces organization override policy', () => {
  const branding = {...ocean, font:'serif'}
  assert.equal(resolveTheme('light', null, {branding:null,allowOverrides:true}, null, 'system').accent, defaultTheme.light.accent)
  assert.equal(resolveTheme('dark', null, {branding,allowOverrides:false}, defaultTheme, 'sans').accent, branding.dark.accent)
  assert.equal(resolveTheme('dark', null, {branding,allowOverrides:false}, defaultTheme, 'sans').font, 'Georgia, serif')
  assert.equal(resolveTheme('dark', ocean, {branding,allowOverrides:true}, defaultTheme, 'sans').accent, defaultTheme.dark.accent)
})

test('a lock with no branding suspends stored palettes and fonts until it is lifted', () => {
  for (const mode of ['light', 'dark']) {
    const personal = {...ocean, font:'serif'}
    const locked = {branding:null,allowOverrides:false}
    const normal = resolveTheme(mode, null, locked, null, 'system')
    assert.deepEqual(resolveTheme(mode, personal, locked, ocean, 'sans'), normal)
    assert.equal(resolveTheme(mode, personal, {...locked,allowOverrides:true}, null, 'system').accent, ocean[mode].accent)
  }
})
