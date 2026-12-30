// Unit tests for the SDK's reader of content from other applications (PRD 0101): node --test, no browser.
import assert from 'node:assert/strict'
import {test} from 'node:test'
import {checkContent, contentReader, contentTable, pngSize} from '../../sdk-typescript/src/content.ts'
import {applicationServices} from '../src/application-services.ts'

const number = value => String.fromCharCode(value >>> 24, value >>> 16 & 255, value >>> 8 & 255, value & 255)
const chunk = (name, data = '') => number(data.length) + name + data + 'crc!'
const start = '\x89PNG\r\n\x1a\n'
const header = (width, height) => chunk('IHDR', number(width) + number(height) + '\x08\x06\0\0\0')
const file = (width, height, middle = chunk('IDAT', 'data'), end = chunk('IEND')) => btoa(start + header(width, height) + middle + end)

const information = {name: 'Costs, A1:B2', alt: 'Costs by month', takenAt: '2026-12-30T10:00:00Z', outdated: false}
const table = {columns: 2, rows: [[{text: 'Tea', header: 'column'}, {text: '5', align: 'right'}]]}
const cells = (count, cell = {text: ''}) => Array.from({length: count}, () => cell)
const turned = 'a' + String.fromCharCode(0x202e) + 'b'

test('a table keeps only what the contract names', () => {
  const given = {kind: 'table', ...information, link: 'https://example.invalid', table: {...table, style: 'x',
    rows: [[{text: 'a\x07b\nc', html: '<b>', bold: true, italic: false, colspan: 1, rowspan: 1}, {text: '<img src=x>'}]]}}
  assert.deepEqual(checkContent(given), {kind: 'table', ...information, takenAt: '2026-12-30T10:00:00.000Z',
    table: {columns: 2, rows: [[{text: 'a b\nc', bold: true}, {text: '<img src=x>'}]]}})
})

test('every place of a table is covered once', () => {
  const spans = {columns: 3, rows: [[{text: 'a', rowspan: 2}, {text: 'b', colspan: 2}], [{text: 'c'}, {text: 'd'}]]}
  assert.deepEqual(contentTable(spans), spans)
  assert.ok(contentTable({columns: 1, rows: [[{text: 'a', rowspan: 2}], []]}))
  for (const rows of [
    [], 'rows', [[]], [[{text: 'a'}]], [cells(3)], [[{text: 'a', colspan: 3}]], [[{text: 'a', rowspan: 2}, {text: 'b'}]],
    [[{text: 'a', rowspan: 2}, {text: 'b'}], cells(2)], [[{text: 'a'}, {text: 'b', rowspan: 2}], [{text: 'c', colspan: 2}]],
    [[{text: 1}, {text: ''}]], [[null, {text: ''}]], [[{text: '', header: 'th'}, {text: ''}]], [[{text: '', align: 'justify'}, {text: ''}]],
    [[{text: '', bold: 1}, {text: ''}]], [[{text: 'x'.repeat(32_768)}, {text: ''}]], [[{text: '', colspan: 1.5}, {text: ''}]],
    Array.from({length: 201}, () => cells(2)),
  ]) assert.equal(contentTable({columns: 2, rows}), undefined, JSON.stringify(rows).slice(0, 80))
  assert.ok(contentTable({columns: 50, rows: Array.from({length: 200}, () => cells(50))}))
  for (const columns of [0, 51, 1.5, '2', undefined]) assert.equal(contentTable({columns, rows: [cells(2)]}), undefined)
  // Together more than 1 MiB, although the characters alone are fewer.
  assert.equal(contentTable({columns: 2, rows: Array.from({length: 20}, () => cells(2, {text: String.fromCharCode(0x20ac).repeat(10_000)}))}), undefined)
})

test('a picture is a still PNG file of the size that it names', () => {
  assert.deepEqual(pngSize(file(30, 20)), {width: 30, height: 20})
  assert.deepEqual(checkContent({kind: 'picture', ...information, picture: {png: file(30, 20), width: 30, height: 20, scale: 2, svg: '<svg>'}}).picture,
    {png: file(30, 20), width: 30, height: 20, scale: 2})
  for (const png of [
    '', 'not base64!', btoa('GIF89a'), file(0, 20), file(8193, 1), file(8000, 8000), file(30, 20, ''),
    file(30, 20, chunk('tEXt', 'a') + chunk('IDAT', 'data')), file(30, 20, chunk('acTL', 'a') + chunk('IDAT', 'data')),
    file(30, 20, chunk('eXIf', 'a') + chunk('IDAT', 'data')), file(30, 20, chunk('IDAT', 'data'), ''),
    file(30, 20, chunk('IDAT', 'data'), chunk('IEND') + '<script>'), file(30, 20, number(2 ** 32 - 1) + 'IDAT' + 'data'),
    btoa(start + header(30, 20) + chunk('IDAT', 'x'.repeat(2_097_152)) + chunk('IEND')),
  ]) assert.equal(pngSize(png), undefined, String(png).slice(0, 60))
  const picture = {png: file(30, 20), width: 30, height: 20}
  for (const wrong of [{width: 31}, {height: '20'}, {scale: 0.5}, {scale: 5}, {scale: '1'}])
    assert.equal(checkContent({kind: 'picture', ...information, picture: {...picture, ...wrong}}), undefined, JSON.stringify(wrong))
})

test('the name, the description and the time are checked', () => {
  const right = {kind: 'table', ...information, table}
  assert.ok(checkContent(right))
  for (const wrong of [{name: 'a\nb'}, {name: turned}, {name: ' '}, {name: 'x'.repeat(201)}, {alt: ''}, {alt: 'x'.repeat(1001)}, {alt: 5},
    {takenAt: 'yesterday'}, {takenAt: '2026-13-40T10:00:00Z'}, {takenAt: 1}, {outdated: 'no'}, {outdated: undefined}, {kind: 'html'}, {kind: 'picture'}])
    assert.equal(checkContent({...right, ...wrong}), undefined, JSON.stringify(wrong))
  for (const wrong of [null, undefined, 'text', [], 5]) assert.equal(checkContent(wrong), undefined)
})

test('four requests run at a time, and a failed one makes room', async () => {
  const running = []
  let most = 0, now = 0
  const services = {
    providers: async () => [{pluginId: 'org.example.sheets', name: 'Sheets'}, {pluginId: 'org.example.other', name: turned}],
    request: (...all) => { most = Math.max(most, ++now); return new Promise((resolve, reject) => running.push({all, resolve, reject})).finally(() => now--) },
  }
  const reader = contentReader(services, new AbortController().signal)
  assert.deepEqual(await reader.providers(), [{pluginId: 'org.example.sheets', name: 'Sheets'}, {pluginId: 'org.example.other', name: 'org.example.other'}])
  await assert.rejects(reader.read('org.example.sheets', '../other'), {problem: 'UNAVAILABLE'})
  const answers = Array.from({length: 7}, (_, i) => reader.read('org.example.sheets', 'ref-' + i).then(content => content.kind, error => error.problem))
  assert.equal(running.length, 4)
  const [plugin, id, major, path, options] = running[0].all
  assert.deepEqual([plugin, id, major, path, options.method, options.body, options.maxBytes],
    ['org.example.sheets', 'fp.content.provider', 1, '/read', 'POST', '{"reference":"ref-0"}', 2_900_000])
  assert.ok(options.signal instanceof AbortSignal)
  const outcomes = [{kind: 'table', ...information, table}, {code: 'CONTENT_UNAVAILABLE'}, {code: 'NOT_CURRENT'}, {code: 'CONTENT_TOO_LARGE'},
    {code: 'constructor'}, new TypeError('gone'), '<html>']
  for (let i = 0; i < 7; i++) {
    while (!running[i]) await new Promise(resolve => setTimeout(resolve))
    const outcome = outcomes[i]
    if (outcome instanceof Error) running[i].reject(outcome)
    else running[i].resolve(new Response(typeof outcome === 'string' ? outcome : JSON.stringify(outcome), {status: outcome.code ? 409 : 200}))
  }
  assert.deepEqual(await Promise.all(answers), ['table', 'UNAVAILABLE', 'NOT_CURRENT', 'TOO_LARGE', 'FAILED', 'FAILED', 'FAILED'])
  assert.equal(most, 4)
})

test('nothing is read after the host has ended', async () => {
  const ended = new AbortController()
  let asked = 0
  const reader = contentReader({providers: async () => [], request: async () => { asked++ }}, ended.signal)
  ended.abort()
  await assert.rejects(reader.read('org.example.sheets', 'a'), {name: 'AbortError'})
  assert.equal(asked, 0)
})

test('it reads through the services that the Shell gives to a module', async context => {
  const asked = []
  let answer = () => Response.json({kind: 'table', ...information, table})
  context.mock.method(globalThis, 'fetch', async (address, options) => {
    if (address.startsWith('/api/v1/services/providers?')) return Response.json({providers: [{pluginId: 'org.example.sheets', name: 'Sheets', version: '1.0.0',
      path: '/api/v1/plugins/org.example.sheets/content', operations: [{method: 'POST', path: '/read'}]}]})
    asked.push([address, options.method, options.body, options.headers.get('X-FP-Organization'), options.headers.get('Content-Type')])
    return answer()
  })
  const {signal} = new AbortController()
  const reader = contentReader(applicationServices({organization: 'household', consumer: 'org.example.documents', signal}), signal)
  const read = (plugin = 'org.example.sheets') => reader.read(plugin, 'a-1').then(content => content.table, error => error.problem)
  assert.deepEqual(await reader.providers(), [{pluginId: 'org.example.sheets', name: 'Sheets'}])
  assert.deepEqual(await read(), table)
  assert.deepEqual(asked, [['/api/v1/plugins/org.example.sheets/content/read', 'POST', '{"reference":"a-1"}', 'household', 'application/json']])
  for (const [made, problem] of [
    [() => Response.json({code: 'CONTENT_UNAVAILABLE'}, {status: 404}), 'UNAVAILABLE'], [() => Response.json({code: 'NOT_CURRENT'}, {status: 409}), 'NOT_CURRENT'],
    [() => Response.json({kind: 'table', ...information, table}, {status: 500}), 'FAILED'], [() => new Response('<html>', {status: 502}), 'FAILED'],
    [() => new Response(' '.repeat(2_900_001) + '{}'), 'FAILED'], [() => { throw new TypeError('gone') }, 'FAILED'],
  ]) {
    answer = made
    assert.equal(await read(), problem)
  }
  assert.equal(await read('org.example.gone'), 'MISSING')
})
