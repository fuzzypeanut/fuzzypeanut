// Shell unit tests for the content picker (PRD 0101): node --test, no browser.
import assert from 'node:assert/strict'
import {registerHooks} from 'node:module'
import {test} from 'node:test'

// The SDK is written for a bundler. Only the request matters here, and the tests bring their own.
let asked
globalThis.answer = async (path, options) => { asked = {path, options}; return {providers: [{pluginId: 'org.example.sheets'}]} }
registerHooks({resolve: (specifier, context, next) => specifier.endsWith('sdk-typescript/src/index')
  ? {url: 'data:text/javascript,export const request = (...all) => globalThis.answer(...all)', shortCircuit: true} : next(specifier.endsWith('sdk-typescript/src/content') ? specifier + '.ts' : specifier, context)})
const {readChoice, serviceProviders, validReference} = await import('../src/content-picker.ts')

const choice = {reference: '6f1c2b9e-0c55-4e0e-9a5e-2f0b8d6c4a11', name: 'Costs, Ledger, A1:B5', live: true}
const character = code => String.fromCodePoint(code)

test('a choice has exactly a reference, a name and whether it is live', () => {
  assert.deepEqual(readChoice(choice), choice)
  assert.ok(Object.isFrozen(readChoice(choice)))
  const foreign = character(0x8cbb) + character(0x7528) + ' ' + character(0x1f4ca)
  assert.equal(readChoice({...choice, name: foreign}).name, foreign)
  for (const value of [undefined, null, 'text', [], {}, {...choice, extra: 1}, {reference: choice.reference, name: 'a'},
    {...choice, live: 'yes'}, {...choice, name: ''}, {...choice, name: '  '}, {...choice, name: 'x'.repeat(201)},
    {...choice, name: 'a\nb'}, {...choice, name: 'a' + character(0x202e) + 'b'}, {...choice, name: 'a' + String.fromCharCode(0xd800)},
    {...choice, name: {toString: () => 'a'}}]) assert.equal(readChoice(value), undefined, String(JSON.stringify(value)))
  assert.equal(readChoice({reference: 'a', live: true, get name() { throw new Error('no') }}), undefined)
})

test('a reference is opaque, short and safe in every place', () => {
  assert.ok(validReference('a'.repeat(512)))
  for (const value of ['', 'a'.repeat(513), 'a b', 'a/b', '<b>', 'a\n', 7, null]) assert.equal(validReference(value), false)
})

test('the list of providers names the application that asks', async () => {
  const signal = new AbortController().signal
  assert.deepEqual(await serviceProviders('household', 'org.example.documents', 'fp.content.provider', 1, signal), [{pluginId: 'org.example.sheets'}])
  assert.equal(asked.path, '/api/v1/services/providers?consumer=org.example.documents&interface=fp.content.provider&major=1')
  assert.deepEqual(asked.options, {signal, headers: {'X-FP-Organization': 'household'}})
})
