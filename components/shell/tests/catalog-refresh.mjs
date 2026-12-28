import assert from 'node:assert/strict'
import {test} from 'node:test'
import {refreshCatalog, retryTransportOnce, transportRetryDelay} from '../src/catalog-refresh.ts'
import {ApiError} from '../../sdk-typescript/src/transport.ts'

// Test fixtures: a mounted module and the catalog that still serves it.
const digest = `sha256:${'a'.repeat(64)}`
const mounted = new Map([['org.fuzzypeanut.contacts', digest]])
const served = {applications: [{pluginId: 'org.fuzzypeanut.contacts', entryDigest: digest}]}
const networkChanged = () => new TypeError('Failed to fetch')

function loader(...outcomes) {
  const signals = []
  const times = []
  const load = async signal => {
    signals.push(signal)
    times.push(performance.now())
    const next = outcomes.shift()
    if (next instanceof Error) throw next
    return next
  }
  return {load, signals, times}
}

test('the retry delay clears a network change and fits the refresh budget', () => {
  assert.ok(transportRetryDelay >= 300, 'a retry 19 ms after the failure hit the same network change (run 50421533401)')
  assert.ok(transportRetryDelay <= 600, 'the retry keeps at least 1.2 s of the 1.8 s refresh budget')
})

test('a transport error followed by a served catalog does not reload', async () => {
  const {load, signals, times} = loader(networkChanged(), served)
  const signal = AbortSignal.timeout(1800)
  const started = performance.now()
  assert.deepEqual(await refreshCatalog(load, signal, mounted), {status: 'ready', catalog: served})
  assert.equal(signals.length, 2)
  assert.ok(signals.every(used => used === signal), 'the retry shares the original refresh budget')
  const wait = times[1] - times[0]
  assert.ok(wait >= transportRetryDelay - 5, `the retry waited ${wait} ms, not ${transportRetryDelay} ms`)
  assert.ok(performance.now() - started < 1800, 'the wait and the retry end within the refresh budget')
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

test('a budget that ends during the retry delay reloads with no retry', async () => {
  const budget = transportRetryDelay / 2
  const started = performance.now()
  const {load, signals} = loader(networkChanged(), served)
  assert.deepEqual(await refreshCatalog(load, AbortSignal.timeout(budget), mounted), {status: 'reload'})
  const elapsed = performance.now() - started
  assert.equal(signals.length, 1)
  assert.ok(elapsed < budget + 150, `the refresh took ${elapsed} ms for a ${budget} ms budget`)
})

test('the retry ends within the original refresh budget', async () => {
  const budget = transportRetryDelay + 300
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
  const {load, signals, times} = loader(networkChanged(), memberships)
  assert.equal(await retryTransportOnce(load, AbortSignal.timeout(1800)), memberships)
  assert.equal(signals.length, 2)
  assert.ok(times[1] - times[0] >= transportRetryDelay - 5, 'the membership retry waits the same delay')
  const {load: twice} = loader(networkChanged(), networkChanged(), memberships)
  await assert.rejects(retryTransportOnce(twice, AbortSignal.timeout(1800)), TypeError)
  const {load: refused, signals: once} = loader(new ApiError(403), memberships)
  await assert.rejects(retryTransportOnce(refused, AbortSignal.timeout(1800)), ApiError)
  assert.equal(once.length, 1)
})

test('dependency refusals distinguish missing providers from circular requirements', async () => {
  const {dependencyError} = await import('../src/dependency-error.ts')
  assert.match(dependencyError('DEPENDENCY_MISSING'), /missing or incompatible.*DEPENDENCY_MISSING/)
  assert.match(dependencyError('DEPENDENCY_CYCLE'), /circular dependency.*DEPENDENCY_CYCLE/)
  for (const code of [null, undefined, 'OTHER', 'toString']) assert.equal(dependencyError(code), undefined)
})
