import assert from 'node:assert/strict'
import {test} from 'node:test'
import {confirmedWrite, unconfirmed} from '../src/confirmed-write.ts'
import {ApiError} from '../../sdk-typescript/src/transport.ts'

function writer(...outcomes) {
  const state = {calls: 0}
  state.write = async () => {
    state.calls++
    const next = outcomes.shift()
    if (next instanceof Error) throw next
    return next
  }
  return state
}
const signal = () => new AbortController().signal

test('a save answered with 503 is sent again until it is confirmed', async () => {
  const save = writer(new ApiError(503), new ApiError(503, 'POLICY_UNAVAILABLE'), {revision: 2})
  assert.deepEqual(await confirmedWrite(save.write, signal()), {revision: 2})
  assert.equal(save.calls, 3)
})

test('after three attempts the failure is shown', async () => {
  const save = writer(new ApiError(503), new ApiError(503), new ApiError(503), {revision: 2})
  await assert.rejects(confirmedWrite(save.write, signal()), {status: 503})
  assert.equal(save.calls, 3)
})

test('a definite answer is never repeated', async () => {
  for (const status of [400, 401, 403, 409, 500]) {
    const save = writer(new ApiError(status), {revision: 2})
    await assert.rejects(confirmedWrite(save.write, signal(), true), {status})
    assert.equal(save.calls, 1)
  }
})

test('a save without an answer is repeated only on request', async () => {
  const manual = writer(new ApiError(0), {revision: 2})
  await assert.rejects(confirmedWrite(manual.write, signal()), {status: 0})
  assert.equal(manual.calls, 1)
  assert.deepEqual(await confirmedWrite(writer(new ApiError(0), {revision: 2}).write, signal(), true), {revision: 2})
})

test('leaving the page ends the repetition', async () => {
  const controller = new AbortController()
  const save = writer(new ApiError(503), {revision: 2})
  const result = confirmedWrite(save.write, controller.signal)
  setTimeout(() => controller.abort(), 50)
  await assert.rejects(result, {status: 503})
  assert.equal(save.calls, 1)
})

test('only an open outcome is called unconfirmed', () => {
  assert.ok(unconfirmed(new ApiError(503)) && unconfirmed(new ApiError(0)) && unconfirmed(new TypeError('lost')))
  assert.ok(!unconfirmed(new ApiError(400)) && !unconfirmed(new ApiError(403)))
})
