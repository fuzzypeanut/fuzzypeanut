import assert from 'node:assert/strict'
import {test} from 'node:test'
import {askForConfirmation, refreshCatalog, retryTransportOnce, transportRetryDelay} from '../src/catalog-refresh.ts'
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
  assert.ok(signals.every(used => used === signals[0]), 'the retry shares the original refresh budget')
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

// The page stands still, as while an application is busy: nothing else runs, and what arrives waits.
const standStill = ms => { const end = performance.now() + ms; while (performance.now() < end) { /* busy */ } }
const silence = signal => new Promise((_, reject) => {
  if (signal.aborted) reject(signal.reason)
  signal.addEventListener('abort', () => reject(signal.reason), {once: true})
})
/** Each outcome answers one question: a value, an error, or 'silence' until the question ends. */
function server(...outcomes) {
  const asked = []
  const load = signal => {
    asked.push(performance.now())
    const next = outcomes.shift()
    if (next === silence) return silence(signal)
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next)
  }
  return {load, asked}
}
const lasting = () => new AbortController().signal

test('a page that stood still while the time ran out asks once more, with a new limit', async () => {
  // The second one ends shortly before the limit: what arrived has not been read yet either.
  for (const [limit, still] of [[400, 700], [600, 550]]) {
    const {load, asked} = server(silence, served)
    const refresh = refreshCatalog(load, lasting(), mounted, limit)
    standStill(still)
    assert.deepEqual(await refresh, {status: 'ready', catalog: served}, `${still} of ${limit} ms`)
    assert.equal(asked.length, 2)
  }
  const memberships = {organizations: ['household']}
  const {load} = server(silence, memberships)
  const membership = askForConfirmation(load, lasting(), 400)
  standStill(700)
  assert.equal(await membership, memberships)
})

test('after a standstill the second answer counts, also when it withdraws', async () => {
  for (const answer of [{applications: []}, new ApiError(403), new ApiError(401)]) {
    const {load, asked} = server(silence, answer, served)
    const refresh = refreshCatalog(load, lasting(), mounted, 400)
    standStill(700)
    assert.deepEqual(await refresh, {status: 'reload'})
    assert.equal(asked.length, 2)
  }
})

test('a refusal acts at once, also if only its beginning was read before the time ran out', async () => {
  let asked = 0
  const refresh = refreshCatalog(signal => {
    asked++
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new ApiError(403)), {once: true}))
  }, lasting(), mounted, 400)
  standStill(700)
  assert.deepEqual(await refresh, {status: 'reload'})
  assert.equal(asked, 1)
})

test('after a standstill a server without an answer gets one more limit, not two', async () => {
  const {load, asked} = server(silence, silence, served)
  const refresh = refreshCatalog(load, lasting(), mounted, 400)
  standStill(700)
  const free = performance.now()
  assert.deepEqual(await refresh, {status: 'reload'})
  const took = performance.now() - free
  assert.equal(asked.length, 2)
  assert.ok(took >= 395 && took < 750, `${took} ms after the standstill`)
})

test('a page that stands still twice does not ask a third time', async () => {
  const outcomes = [silence, silence, served]
  let asked = 0
  const refresh = refreshCatalog(signal => {
    if (++asked === 2) setTimeout(standStill, 0, 700)
    const next = outcomes.shift()
    return next === silence ? silence(signal) : Promise.resolve(next)
  }, lasting(), mounted, 400)
  standStill(700)
  assert.deepEqual(await refresh, {status: 'reload'})
  assert.equal(asked, 2)
})

test('a server without an answer gets no second question, also if the page stood still earlier', async () => {
  for (const still of [0, 500]) {
    const {load, asked} = server(silence, served)
    const started = performance.now()
    const refresh = refreshCatalog(load, lasting(), mounted, 1200)
    standStill(still)
    assert.deepEqual(await refresh, {status: 'reload'})
    const took = performance.now() - started
    assert.equal(asked.length, 1, `${still} ms`)
    assert.ok(took >= 1195 && took < 2000, `${took} ms`)
  }
})

test('a page that is closed during a standstill asks nothing more', async () => {
  const closing = new AbortController()
  const {load, asked} = server(silence, served)
  const question = askForConfirmation(load, closing.signal, 400)
  closing.abort()
  standStill(700)
  await assert.rejects(question, {name: 'AbortError'})
  assert.equal(asked.length, 1)
})

test('an application that hangs does not reload the page, at exactly its digest and only while the answer names it', async () => {
  const id = 'org.fuzzypeanut.contacts', other = 'org.fuzzypeanut.mail'
  const refresh = catalog => refreshCatalog(async () => catalog, lasting(), mounted)
  const waiting = {applications: [], waiting: [{pluginId: id, entryDigest: digest}]}
  assert.deepEqual(await refresh(waiting), {status: 'ready', catalog: waiting})
  for (const [text, value] of Object.entries({
    'withdrawn': [], 'no field': undefined, 'another digest': [{pluginId: id, entryDigest: 'sha256:' + 'b'.repeat(64)}],
    'another application': [{pluginId: other, entryDigest: digest}], 'no digest': [{pluginId: id}], 'only an ID': [id],
    'nothing': [null], 'no list': {pluginId: id, entryDigest: digest}, 'a text': id, 'null': null,
  })) assert.deepEqual(await refresh({applications: [], waiting: value}), {status: 'reload'}, text)
  // One that hangs does not cover another one that was withdrawn.
  assert.deepEqual(await refreshCatalog(async () => waiting, lasting(), new Map([...mounted, [other, digest]])), {status: 'reload'})
  // The last answer counts for nothing.
  assert.deepEqual(await refresh({applications: []}), {status: 'reload'})
})

test('dependency refusals distinguish missing providers from circular requirements', async () => {
  const {dependencyError} = await import('../src/dependency-error.ts')
  assert.match(dependencyError('DEPENDENCY_MISSING'), /missing or incompatible.*DEPENDENCY_MISSING/)
  assert.match(dependencyError('DEPENDENCY_CYCLE'), /circular dependency.*DEPENDENCY_CYCLE/)
  for (const code of [null, undefined, 'OTHER', 'toString']) assert.equal(dependencyError(code), undefined)
})
