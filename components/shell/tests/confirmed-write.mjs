import assert from 'node:assert/strict'
import {test} from 'node:test'
import {confirmedWrite, UnconfirmedWrite} from '../src/confirmed-write.ts'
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
const unconfirmed = status => failure => failure instanceof UnconfirmedWrite && failure.status === status

test('a save answered with 503 is sent again until it is confirmed', async () => {
  const save = writer(new ApiError(503), new ApiError(503, 'POLICY_UNAVAILABLE'), {revision: 2})
  assert.deepEqual(await confirmedWrite(save.write, signal()), {revision: 2})
  assert.equal(save.calls, 3)
})

test('after three attempts the failure is shown', async () => {
  const save = writer(new ApiError(503), new ApiError(503), new ApiError(503), {revision: 2})
  await assert.rejects(confirmedWrite(save.write, signal()), unconfirmed(503))
  assert.equal(save.calls, 3)
})

test('a definite answer is never repeated', async () => {
  for (const status of [400, 401, 403, 409]) {
    const failure = new ApiError(status)
    const save = writer(failure, {revision: 2})
    await assert.rejects(confirmedWrite(save.write, signal(), {unanswered: true}), caught => caught === failure)
    assert.equal(save.calls, 1)
  }
})

test('a save without an answer is repeated only on request', async () => {
  const manual = writer(new ApiError(0), {revision: 2})
  await assert.rejects(confirmedWrite(manual.write, signal()), unconfirmed(0))
  assert.equal(manual.calls, 1)
  assert.deepEqual(await confirmedWrite(writer(new ApiError(0), {revision: 2}).write, signal(), {unanswered: true}),
    {revision: 2})
})

test('leaving the page ends the repetition', async () => {
  const controller = new AbortController()
  const save = writer(new ApiError(503), {revision: 2})
  const result = confirmedWrite(save.write, controller.signal)
  setTimeout(() => controller.abort(), 50)
  await assert.rejects(result, unconfirmed(503))
  assert.equal(save.calls, 1)
})

test('a conflict with the save itself is repeated until the stored answer is found', async () => {
  // The first commit was still running when the repeat arrived, so the repeat met a revision that was about to change.
  const save = writer(new ApiError(503), new ApiError(409, 'POLICY_CONFLICT'), {revision: 2})
  assert.deepEqual(await confirmedWrite(save.write, signal()), {revision: 2})
  assert.equal(save.calls, 3)
  // The person saves again after an unconfirmed attempt.
  assert.deepEqual(await confirmedWrite(writer(new ApiError(409), {revision: 2}).write, signal(), {open: true}), {revision: 2})
})

test('a refusal or conflict after an open answer is not reported as a definite failure', async () => {
  for (const status of [401, 403]) {
    const save = writer(new ApiError(503), new ApiError(status), {revision: 2})
    await assert.rejects(confirmedWrite(save.write, signal()), unconfirmed(status))
    assert.equal(save.calls, 2)
    await assert.rejects(confirmedWrite(writer(new ApiError(status)).write, signal(), {open: true}), unconfirmed(status))
  }
  const conflict = writer(new ApiError(503), new ApiError(409), new ApiError(409), {revision: 2})
  await assert.rejects(confirmedWrite(conflict.write, signal()), unconfirmed(409))
  assert.equal(conflict.calls, 3)
})

test('a failure without a definite answer is unconfirmed', async () => {
  await assert.rejects(confirmedWrite(writer(new ApiError(500)).write, signal()), unconfirmed(500))
  await assert.rejects(confirmedWrite(writer(new TypeError('lost')).write, signal()), unconfirmed(undefined))
})
