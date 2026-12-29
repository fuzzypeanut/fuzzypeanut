import assert from 'node:assert/strict'
import {test} from 'node:test'
import {judgeCatalog, retryTransportOnce, transportRetryDelay} from '../src/catalog-refresh.ts'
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

test('one transport error is retried after the delay, with the same signal', async () => {
  const {load, signals, times} = loader(networkChanged(), served)
  const signal = AbortSignal.timeout(1800)
  assert.equal(await retryTransportOnce(load, signal), served)
  assert.equal(signals.length, 2)
  assert.ok(signals.every(used => used === signal), 'the retry shares the original limit')
  const wait = times[1] - times[0]
  assert.ok(wait >= transportRetryDelay - 5, `the retry waited ${wait} ms, not ${transportRetryDelay} ms`)
})

test('a second transport error is final', async () => {
  const {load, signals} = loader(networkChanged(), networkChanged(), served)
  await assert.rejects(retryTransportOnce(load, AbortSignal.timeout(1800)), TypeError)
  assert.equal(signals.length, 2, 'exactly one retry')
})

for (const failure of [401, 403, 404, 500, 503].map(status => new ApiError(status)).concat(new SyntaxError('Unexpected token'))) {
  test(`${failure.name} ${failure.status ?? ''} is not retried`, async () => {
    const {load, signals} = loader(failure, served)
    await assert.rejects(retryTransportOnce(load, AbortSignal.timeout(1800)), error => error === failure)
    assert.equal(signals.length, 1)
  })
}

test('a limit that ends before or during the delay allows no retry', async () => {
  const {load: late, signals: once} = loader(networkChanged(), served)
  await assert.rejects(retryTransportOnce(late, AbortSignal.abort(new DOMException('timed out', 'TimeoutError'))))
  assert.equal(once.length, 1)
  const budget = transportRetryDelay / 2
  const started = performance.now()
  const {load, signals} = loader(networkChanged(), served)
  await assert.rejects(retryTransportOnce(load, AbortSignal.timeout(budget)))
  const elapsed = performance.now() - started
  assert.equal(signals.length, 1)
  assert.ok(elapsed < budget + 150, `the request took ${elapsed} ms for a ${budget} ms limit`)
})

test('the retry ends within the original limit', async () => {
  const budget = transportRetryDelay + 300
  const started = Date.now()
  let attempts = 0
  // Test-only loader: the first attempt fails at once, the retry hangs until the shared signal aborts it.
  const load = signal => {
    attempts += 1
    if (attempts === 1) return Promise.reject(networkChanged())
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), {once: true}))
  }
  await assert.rejects(retryTransportOnce(load, AbortSignal.timeout(budget)))
  const elapsed = Date.now() - started
  assert.equal(attempts, 2)
  assert.ok(elapsed < budget + 150, `the request took ${elapsed} ms for a ${budget} ms limit`)
})

test('a catalog confirms, withdraws or leaves open the loaded modules', () => {
  const contacts = 'org.fuzzypeanut.contacts'
  const two = new Map([...mounted, ['org.fuzzypeanut.mail', digest]])
  assert.equal(judgeCatalog(served, mounted), 'yes')
  assert.equal(judgeCatalog({applications: []}, new Map()), 'yes')
  assert.equal(judgeCatalog({applications: []}, mounted), 'no')
  assert.equal(judgeCatalog({applications: [{pluginId: contacts, entryDigest: `sha256:${'b'.repeat(64)}`}]}, mounted), 'no')
  assert.equal(judgeCatalog({applications: [], unchecked: [contacts]}, mounted), 'unknown')
  assert.equal(judgeCatalog({applications: [], unchecked: ['org.fuzzypeanut.files']}, mounted), 'no')
  assert.equal(judgeCatalog({applications: [], unchecked: [contacts]}, two), 'no', 'one is withdrawn, whatever is unknown about the other')
  assert.equal(judgeCatalog({...served, unchecked: ['org.fuzzypeanut.mail']}, two), 'unknown')
})

test('dependency refusals distinguish missing providers from circular requirements', async () => {
  const {dependencyError} = await import('../src/dependency-error.ts')
  assert.match(dependencyError('DEPENDENCY_MISSING'), /missing or incompatible.*DEPENDENCY_MISSING/)
  assert.match(dependencyError('DEPENDENCY_CYCLE'), /circular dependency.*DEPENDENCY_CYCLE/)
  for (const code of [null, undefined, 'OTHER', 'toString']) assert.equal(dependencyError(code), undefined)
})
