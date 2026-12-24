import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {watchLifecycle} from './lifecycle.mjs'

const admin = 'https://admin.invalid'
const browser = new EventEmitter()
const history = watchLifecycle(browser, admin)
const plugins = admin + '/api/v1/admin/plugins'
function send(method, url, status, errorText) {
  const request = {url: () => url, method: () => method, failure: () => ({errorText})}
  browser.emit('request', request)
  if (status) browser.emit('response', {request: () => request, status: () => status})
  if (errorText || status) browser.emit(errorText ? 'requestfailed' : 'requestfinished', request)
}

send('GET', plugins + '/uninstall?member=private', 200, 'net::ERR_NETWORK_CHANGED')
send('PUT', plugins + '/uninstall', null, 'private failure detail')
send('PUT', plugins, 403)
send('GET', plugins, 502)
send('PUT', plugins + '/uninstall', 202)
send('GET', plugins + '/uninstall', 200)
send('GET', plugins + '/uninstall')
send('GET', plugins.replace('admin.', 'foreign.'), 200)
send('GET', plugins + '/private', 403)
send('POST', plugins, 500)
send('GET', admin + '/api/v1/admin/accounts', 200)
assert.deepEqual(history().map(({method, operation, status, outcome, transport}) =>
  [method, operation, status, outcome, transport]), [
  ['GET', 'retained-catalog', 200, 'lost-read', 'network-changed'],
  ['PUT', 'uninstall', undefined, 'unconfirmed-write', undefined],
  ['PUT', 'disable', 403, 'refused', undefined],
  ['GET', 'catalog', 502, 'service-error', undefined],
  ['PUT', 'uninstall', 202, 'accepted', undefined],
  ['GET', 'retained-catalog', 200, 'complete', undefined],
  ['GET', 'retained-catalog', undefined, 'pending', undefined],
])
for (let i = 0; i < 100; i++) send('GET', plugins + '/uninstall', 200)
send('GET', plugins + '/available', 503)
assert.equal(history().length, 32)
assert.equal(history()[0].outcome, 'lost-read')
assert.equal(history().at(-1).status, 503)
assert.ok(history().every(event => Number.isInteger(event.startMs) && Number.isInteger(event.elapsedMs)))
assert.doesNotMatch(JSON.stringify(history()), /private|invalid|https:|\/api\//)
console.log('PASS lifecycle evidence separates failed reads, uncertain writes, refusals and pending requests without capturing request data')
