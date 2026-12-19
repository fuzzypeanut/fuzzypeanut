import assert from 'node:assert/strict'
import {test} from 'node:test'
import {refreshCatalog, retryTransportOnce} from '../src/catalog-refresh.ts'
import {ApiError} from '../../sdk-typescript/src/transport.ts'

// Test fixtures: a mounted module and the catalog that still serves it.
const digest = `sha256:${'a'.repeat(64)}`
const mounted = new Map([['org.fuzzypeanut.contacts', digest]])
const served = {applications: [{pluginId: 'org.fuzzypeanut.contacts', entryDigest: digest}]}
const networkChanged = () => new TypeError('Failed to fetch')

function loader(...outcomes) {
  const signals = []
  const load = async signal => {
    signals.push(signal)
    const next = outcomes.shift()
    if (next instanceof Error) throw next
    return next
  }
  return {load, signals}
}

test('a transport error followed by a served catalog does not reload', async () => {
  const {load, signals} = loader(networkChanged(), served)
  const signal = AbortSignal.timeout(1800)
  assert.deepEqual(await refreshCatalog(load, signal, mounted), {status: 'ready', catalog: served})
  assert.equal(signals.length, 2)
  assert.ok(signals.every(used => used === signal), 'the retry shares the original refresh budget')
})

test('two transport errors reload while a module is mounted', async () => {
  const {load, signals} = loader(networkChanged(), networkChanged(), served)
  assert.deepEqual(await refreshCatalog(load, AbortSignal.timeout(1800), mounted), {status: 'reload'})
  assert.equal(signals.length, 2, 'exactly one retry')
})

test('two transport errors without a mounted module report the failure', async () => {
  const failure = networkChanged()
  const {load} = loader(networkChanged(), failure)
  assert.deepEqual(await refreshCatalog(load, AbortSignal.timeout(1800), new Map()), {status: 'failed', failure})
})

for (const status of [401, 403, 404, 500, 503]) {
  test(`HTTP ${status} reloads at once with no retry`, async () => {
    const {load, signals} = loader(new ApiError(status), served)
    assert.deepEqual(await refreshCatalog(load, AbortSignal.timeout(1800), mounted), {status: 'reload'})
    assert.equal(signals.length, 1)
  })
}

test('a malformed response body is not retried', async () => {
  const {load, signals} = loader(new SyntaxError('Unexpected token'), served)
  assert.deepEqual(await refreshCatalog(load, AbortSignal.timeout(1800), mounted), {status: 'reload'})
  assert.equal(signals.length, 1)
})

test('a catalog that no longer serves the mounted digest reloads with no retry', async () => {
  const replaced = {applications: [{pluginId: 'org.fuzzypeanut.contacts', entryDigest: `sha256:${'b'.repeat(64)}`}]}
  const {load, signals} = loader(replaced, served)
  assert.deepEqual(await refreshCatalog(load, AbortSignal.timeout(1800), mounted), {status: 'reload'})
  assert.equal(signals.length, 1)
  const {load: withdrawn} = loader({applications: []})
  assert.deepEqual(await refreshCatalog(withdrawn, AbortSignal.timeout(1800), mounted), {status: 'reload'})
})

test('a timeout is not retried', async () => {
  const signal = AbortSignal.abort(new DOMException('timed out', 'TimeoutError'))
  const {load, signals} = loader(new TypeError('Failed to fetch'), served)
  assert.deepEqual(await refreshCatalog(load, signal, mounted), {status: 'reload'})
  assert.equal(signals.length, 1)
})

test('the retry ends within the original refresh budget', async () => {
  const budget = 300
  const started = Date.now()
  let attempts = 0
  // Test-only loader: the first attempt fails at once, the retry hangs until the shared signal aborts it.
  const load = signal => {
    attempts += 1
    if (attempts === 1) return Promise.reject(networkChanged())
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), {once: true}))
  }
  assert.deepEqual(await refreshCatalog(load, AbortSignal.timeout(budget), mounted), {status: 'reload'})
  const elapsed = Date.now() - started
  assert.equal(attempts, 2)
  assert.ok(elapsed < budget + 150, `the refresh took ${elapsed} ms for a ${budget} ms budget`)
})

test('the membership refresh retries one transport error and never an HTTP refusal', async () => {
  const memberships = {organizations: ['household']}
  const {load, signals} = loader(networkChanged(), memberships)
  assert.equal(await retryTransportOnce(load, AbortSignal.timeout(1800)), memberships)
  assert.equal(signals.length, 2)
  const {load: twice} = loader(networkChanged(), networkChanged(), memberships)
  await assert.rejects(retryTransportOnce(twice, AbortSignal.timeout(1800)), TypeError)
  const {load: refused, signals: once} = loader(new ApiError(403), memberships)
  await assert.rejects(retryTransportOnce(refused, AbortSignal.timeout(1800)), ApiError)
  assert.equal(once.length, 1)
})
