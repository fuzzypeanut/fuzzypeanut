import assert from 'node:assert/strict'
import {test} from 'node:test'
import {importApplication} from '../src/application-module.ts'

const uri = '/api/v1/ui/household/org.fuzzypeanut.documents/' + 'a'.repeat(64)
const failed = () => new TypeError('Failed to fetch dynamically imported module')

/** Serves `statuses` to the diagnostic requests; `outcomes` are what each import attempt gives. */
function service(t, outcomes, statuses) {
  t.mock.timers.enable({apis: ['setTimeout']})
  t.mock.method(globalThis, 'fetch', async () => {
    const status = statuses.shift()
    if (!status) throw new TypeError('Failed to fetch')
    return new Response(null, {status})
  })
  const addresses = []
  const load = async address => {
    addresses.push(address)
    const next = outcomes.shift()
    if (next instanceof Error) throw next
    return next
  }
  const pass = async ms => { for (let n = 0; n < 20; n++) await Promise.resolve(); t.mock.timers.tick(ms); for (let n = 0; n < 20; n++) await Promise.resolve() }
  return {load, addresses, pass}
}

test('an application whose service is away is loaded once it is back', async t => {
  const module = {mount() {}}
  const {load, addresses, pass} = service(t, [failed(), failed(), module], [503, 0])
  const loading = importApplication(uri, new AbortController().signal, load)
  await pass(1000)
  await pass(2000)
  assert.equal(await loading, module)
  assert.deepEqual(addresses, [uri, uri + '#1', uri + '#2'], 'each attempt has its own address')
})

test('a refused module is not requested again', async t => {
  const {load, addresses} = service(t, [failed()], [404])
  await assert.rejects(importApplication(uri, new AbortController().signal, load), /Failed to fetch/)
  assert.equal(addresses.length, 1)
})

test('a module that arrives but does not run fails after one more attempt', async t => {
  const {load, addresses} = service(t, [new SyntaxError('broken'), new SyntaxError('broken')], [200])
  await assert.rejects(importApplication(uri, new AbortController().signal, load), /broken/)
  assert.equal(addresses.length, 2)
})

test('leaving the application ends the attempts', async t => {
  const controller = new AbortController()
  const {load, addresses, pass} = service(t, [failed(), {}], [503])
  const loading = assert.rejects(importApplication(uri, controller.signal, load))
  await pass(500)
  controller.abort()
  await loading
  assert.equal(addresses.length, 1)
})
