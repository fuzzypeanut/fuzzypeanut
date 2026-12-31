// Shell unit tests for the requests of a module to other applications (PRD 0100): node --test, no browser.
import assert from 'node:assert/strict'
import {test} from 'node:test'
import {answerLimit, applicationServices} from '../src/application-services.ts'
import {directionTexts, refusalText, stateText, withdrawalText} from '../src/connection-text.ts'

const mail = 'org.example.mail', tracker = 'org.example.tracker', wanted = 'fp.mail.receiver'
const route = `/api/v1/plugins/${tracker}/receiver`
const offer = {pluginId: tracker, name: 'Tracker', version: '1.0.0', path: route,
  operations: [{method: 'GET', path: '/destinations'}, {method: 'GET', path: '/destinations/{id}'}, {method: 'POST', path: '/drafts'}]}

/** The Gateway: its list of providers, and `answer` for the provider's route. */
function gateway(t, answer = () => new Response('{}'), offers = [offer]) {
  const lists = [], requests = [], controller = new AbortController()
  t.mock.method(globalThis, 'fetch', async (address, init) => {
    if (String(address).startsWith('/api/v1/services/providers?')) {
      lists.push({address, ...init})
      return Response.json({providers: offers})
    }
    requests.push({address, ...init})
    return answer(init)
  })
  return {lists, requests, controller, services: applicationServices({organization: 'one', consumer: mail, signal: controller.signal})}
}
const code = value => error => error.code === value

test('a module names a plugin and an interface and gets no address', async t => {
  const {services, lists, requests} = gateway(t)
  assert.ok(Object.isFrozen(services))
  assert.deepEqual(await services.providers(wanted, 1), [{pluginId: tracker, name: 'Tracker', version: '1.0.0'}])
  assert.equal(lists[0].address, `/api/v1/services/providers?consumer=${mail}&interface=${wanted}&major=1`)
  assert.equal(lists[0].headers.get('X-FP-Organization'), 'one')
  const response = await services.request(tracker, wanted, 1, '/destinations?limit=10')
  assert.deepEqual([response.status, await response.text()], [200, '{}'])
  const [sent] = requests
  assert.deepEqual([sent.address, sent.method, sent.redirect, sent.credentials], [route + '/destinations?limit=10', 'GET', 'error', 'same-origin'])
  await services.request(tracker, wanted, 1, '/drafts', {method: 'post', body: '{}', headers: {'Content-Type': 'application/json'}})
  assert.deepEqual([requests[1].method, requests[1].body, requests[1].headers.get('Content-Type')], ['POST', '{}', 'application/json'])
})

test('the organization is the one of the mount in every form of headers', async t => {
  const {services, requests} = gateway(t)
  for (const headers of [{'X-FP-Organization': 'two'}, {'x-fp-organization': 'two', 'X-FP-ORGANIZATION': 'three'}, [['x-fp-organization', 'two'], ['X-FP-Organization', 'three']],
    new Headers({'x-Fp-Organization': 'two'}), undefined]) {
    await services.request(tracker, wanted, 1, '/destinations', {headers})
    assert.equal(requests.at(-1).headers.get('X-FP-Organization'), 'one')
  }
})

test('nothing else is sent than an offered operation of a listed provider', async t => {
  const {services, requests} = gateway(t)
  await assert.rejects(services.request('org.example.other', wanted, 1, '/destinations'), code('PROVIDER_UNAVAILABLE'))
  for (const [path, method] of [['/destination', 'GET'], ['/destinations', 'POST'], ['/destinations/a/b', 'GET'], ['/drafts', 'DELETE'], ['/', 'GET']]) {
    await assert.rejects(services.request(tracker, wanted, 1, path, {method}), method + path)
  }
  for (const path of ['destinations', '/../secrets', '/destinations/..', '/destinations/./', '/destinations/%2e%2e', '/destinations/a%2fb', '//host/x', '/destinations/',
    '/destinations\\x', '/destinations#x', 'https://other.example/', '/destinations/ä', undefined, {}]) {
    await assert.rejects(services.request(tracker, wanted, 1, path), String(path))
  }
  await assert.rejects(services.providers('a/b', 1), TypeError)
  await assert.rejects(services.providers(wanted, 0), TypeError)
  assert.equal(requests.length, 0)
  for (const path of ['/api/v1/admin/accounts', '/api/v1/plugins', `/api/v1/plugins/${tracker}2`, `/api/v1/plugins/${mail}`, `/api/v1/plugins/${tracker}/../${mail}`]) {
    const outside = gateway(t, undefined, [{...offer, path}])
    await assert.rejects(outside.services.request(tracker, wanted, 1, '/destinations'), TypeError, path)
    assert.equal(outside.requests.length, 0)
  }
})

test('the offered route can be the root of the provider', async t => {
  const {services, requests} = gateway(t, undefined, [{...offer, path: `/api/v1/plugins/${tracker}`}])
  await services.request(tracker, wanted, 1, '/drafts', {method: 'POST', body: '{}'})
  assert.equal(requests[0].address, `/api/v1/plugins/${tracker}/drafts`)
})

test('a provider that left the list gets nothing after five seconds', async t => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const offers = [offer]
  const {services, lists, requests} = gateway(t, undefined, offers)
  await services.request(tracker, wanted, 1, '/destinations')
  now = 4999
  await services.request(tracker, wanted, 1, '/destinations')
  assert.equal(lists.length, 1)
  offers.pop()
  now = 5000
  await assert.rejects(services.request(tracker, wanted, 1, '/destinations'), code('PROVIDER_UNAVAILABLE'))
  assert.deepEqual([lists.length, requests.length], [2, 2])
})

test('an answer ends at its limit, and a module can only lower it', async t => {
  let size = 0
  const chunks = () => new Response(new ReadableStream({start(controller) {
    for (let left = size; left > 0; left -= 65536) controller.enqueue(new Uint8Array(Math.min(left, 65536)))
    controller.close()
  }}))
  const {services} = gateway(t, () => chunks())
  const length = async maxBytes => (await (await services.request(tracker, wanted, 1, '/destinations', {maxBytes})).arrayBuffer()).byteLength
  size = answerLimit
  for (const maxBytes of [undefined, 0, -1, NaN, Infinity, 'x', '99999999', null, answerLimit * 2]) assert.equal(await length(maxBytes), answerLimit)
  size = answerLimit + 1
  for (const maxBytes of [undefined, 0, -1, NaN, Infinity, 'x', '99999999', null, answerLimit * 2]) await assert.rejects(length(maxBytes), TypeError, String(maxBytes))
  size = 100
  assert.equal(await length(100), 100)
  await assert.rejects(length(99), TypeError)
  const stated = gateway(t, () => new Response('x', {headers: {'Content-Length': String(answerLimit + 1)}}))
  await assert.rejects(stated.services.request(tracker, wanted, 1, '/destinations'), TypeError)
  const empty = gateway(t, () => new Response(null, {status: 204}))
  assert.equal((await empty.services.request(tracker, wanted, 1, '/destinations')).status, 204)
})

test('a change without an answer is unknown, and a read is a plain failure', async t => {
  const {services} = gateway(t, () => { throw new TypeError('Failed to fetch') })
  await assert.rejects(services.request(tracker, wanted, 1, '/drafts', {method: 'POST'}), code('OPERATION_OUTCOME_UNKNOWN'))
  await assert.rejects(services.request(tracker, wanted, 1, '/destinations'), TypeError)
  // The answer began and broke off, or is too long.
  const change = async ({services}) => (await services.request(tracker, wanted, 1, '/drafts', {method: 'POST', maxBytes: 2})).text()
  const read = async ({services}) => (await services.request(tracker, wanted, 1, '/destinations')).text()
  const broken = gateway(t, () => {
    let sent = false
    return new Response(new ReadableStream({pull(controller) {
      if (sent) return controller.error(new TypeError('network error'))
      sent = true
      controller.enqueue(new Uint8Array(1))
    }}))
  })
  await assert.rejects(change(broken), code('OPERATION_OUTCOME_UNKNOWN'))
  await assert.rejects(read(broken), TypeError)
  await assert.rejects(change(gateway(t, () => new Response(new Uint8Array(3)))), code('OPERATION_OUTCOME_UNKNOWN'))
})

test('requests end with the mount', async t => {
  const {services, controller, requests, lists} = gateway(t)
  await services.request(tracker, wanted, 1, '/destinations')
  assert.equal(requests[0].signal.aborted, false)
  controller.abort()
  assert.equal(requests[0].signal.aborted, true)
  await assert.rejects(services.request(tracker, wanted, 1, '/destinations'), {name: 'AbortError'})
  await assert.rejects(services.providers(wanted, 1), {name: 'AbortError'})
  assert.deepEqual([requests.length, lists.length], [1, 1])
})

test('the page says what a connection allows and why it does not work', () => {
  assert.deepEqual(directionTexts({directions: ['call']}, 'Mail', 'Tracker'), ['Mail may send data to Tracker and read its answers.'])
  assert.deepEqual(directionTexts({directions: ['call', 'return']}, 'Mail', 'Tracker'), ['Mail may send data to Tracker and read its answers.',
    'Tracker may also ask Mail for data and send data to it.'])
  assert.match(withdrawalText({state: 'valid', directions: ['call']}, 'Mail', 'Tracker'), /^Mail can then no longer reach Tracker .* within 5 seconds/)
  assert.match(withdrawalText({state: 'paused', directions: ['call', 'return']}, 'Mail', 'Tracker'), /no longer reach each other/)
  assert.match(withdrawalText({state: 'requested', directions: ['call']}, 'Mail', 'Tracker'), /^Mail gets no access to Tracker/)
  assert.match(stateText({state: 'requested', reason: 'NOT_CONFIRMED'}), /allows nothing yet/)
  assert.match(stateText({state: 'paused', reason: 'SET_ASIDE'}), /uninstalled/)
  assert.equal(stateText({state: 'paused', reason: 'constructor2'}), 'Paused')
  assert.match(refusalText(403, undefined, true), /your own access to this place/)
  assert.doesNotMatch(refusalText(403, undefined, false), /place/)
  assert.match(refusalText(409, 'REVISION_CONFLICT', true), /changed meanwhile/)
  assert.match(refusalText(409, 'constructor', true), /was refused/)
})
