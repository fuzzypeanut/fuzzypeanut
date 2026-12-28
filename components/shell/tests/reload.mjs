import assert from 'node:assert/strict'
import {test} from 'node:test'
import {reloadWhenClosed} from '../src/reload.ts'

const settle = async () => { for (let n = 0; n < 20; n++) await Promise.resolve() }

test('the page is reloaded after the application has closed, not before', async t => {
  t.mock.timers.enable({apis: ['setTimeout']})
  const closed = Promise.withResolvers()
  let reloads = 0
  void reloadWhenClosed(closed.promise, () => reloads++)
  t.mock.timers.tick(999)
  await settle()
  assert.equal(reloads, 0)
  closed.resolve()
  await settle()
  assert.equal(reloads, 1)
  t.mock.timers.tick(1000)
  await settle()
  assert.equal(reloads, 1)
})

test('an application that does not close, or fails to, does not stop the reload', async t => {
  t.mock.timers.enable({apis: ['setTimeout']})
  let reloads = 0
  void reloadWhenClosed(new Promise(() => {}), () => reloads++)
  t.mock.timers.tick(1000)
  await settle()
  assert.equal(reloads, 1)
  void reloadWhenClosed(Promise.reject(new Error('teardown failed')), () => reloads++)
  await settle()
  assert.equal(reloads, 2)
})
