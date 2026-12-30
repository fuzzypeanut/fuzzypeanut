// Shell unit tests for the assistant's dialog (PRD 0103): node --test, no browser.
import assert from 'node:assert/strict'
import {registerHooks} from 'node:module'
import {test} from 'node:test'

registerHooks({resolve: (specifier, context, next) => next(specifier.endsWith('sdk-typescript/src/text-assistant') ? specifier + '.ts' : specifier, context)})
const {readRequest, readResult} = await import('../src/text-assistant.ts')
const {assistantLines, assistantTextBytes, isAssistantText} = await import('../../sdk-typescript/src/text-assistant.ts')
const character = code => String.fromCodePoint(code)

test('a text has at most 64 KiB and no control characters', () => {
  const wide = character(0x1f4ca)
  for (const text of ['a', 'one\ntwo\tthree', 'a'.repeat(assistantTextBytes), wide.repeat(assistantTextBytes / 4), 'a' + character(0x202e) + 'b']) {
    assert.equal(isAssistantText(text), true)
  }
  for (const text of ['', 'a'.repeat(assistantTextBytes + 1), wide.repeat(assistantTextBytes / 4) + 'a', 'a\r\nb', 'a\0', 'a' + character(0x85),
    'a' + String.fromCharCode(0xd800), 7, null, undefined, {toString: () => 'a'}]) assert.equal(isAssistantText(text), false)
})

test('other line ends become line feeds', () => {
  assert.equal(assistantLines('a\r\nb\rc' + character(0x2028) + 'd' + character(0x85) + 'e\n'), 'a\nb\nc\nd\ne\n')
})

test('a request is copied and anything else is a TypeError', () => {
  const given = {text: 'a', use: 'replace', other: 1}
  assert.deepEqual(readRequest(given), {text: 'a', use: 'replace'})
  assert.ok(Object.isFrozen(readRequest(given)))
  for (const value of [undefined, null, 'a', {}, {text: 'a'}, {text: 'a', use: 'delete'}, {text: '', use: 'insert'}]) assert.throws(() => readRequest(value), TypeError)
})

test('a result is exactly one text', () => {
  assert.deepEqual(readResult({text: '<b>a</b>'}), {text: '<b>a</b>'})
  for (const value of [undefined, null, 'a', [], {}, {text: ''}, {text: 'a', html: 'b'}, {text: 'a\0'}, {get text() { throw new Error('no') }}]) {
    assert.equal(readResult(value), undefined)
  }
})
