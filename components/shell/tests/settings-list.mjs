import test from 'node:test'
import assert from 'node:assert/strict'
import {followSettingsList, refreshEvery, retryPauses} from '../src/settings-list.ts'

const files = {id:'org.fuzzypeanut.files', label:'Files'}
const mail = {id:'org.fuzzypeanut.mail', label:'Mail'}
const complete = (...applications) => ({applications, unavailable:false})
const partial = (...applications) => ({applications, unavailable:true})
const refused = status => Object.assign(new Error('refused'), {status})

function follow(t, answers, hidden = () => false) {
  t.mock.timers.enable({apis:['setTimeout']})
  const shown = []
  let reads = 0
  const list = followSettingsList(async () => {
    const answer = answers[Math.min(reads++, answers.length - 1)]
    if (answer instanceof Error) throw answer
    return answer
  }, (applications, state) => shown.push([state, ...applications.map(app => app.label)]), hidden)
  t.after(list.stop)
  return {list, shown, reads:() => reads, async pass(ms) {
    t.mock.timers.tick(ms)
    for (let turn = 0; turn < 10; turn++) await Promise.resolve()
  }}
}

test('an application that starts serving while the page is open appears without leaving it', async t => {
  const page = follow(t, [complete(mail), complete(files, mail)])
  await page.list.reload()
  await page.pass(refreshEvery)
  assert.deepEqual(page.shown, [['complete', 'Mail'], ['complete', 'Files', 'Mail']])
})

test('an incomplete list is read again, keeps what is shown and reports the recovery once', async t => {
  const page = follow(t, [complete(files, mail), partial(mail), refused(503), complete(files, mail)])
  await page.list.reload()
  await page.pass(refreshEvery)
  await page.pass(retryPauses[0])
  await page.pass(retryPauses[1])
  await page.pass(refreshEvery)
  assert.deepEqual(page.shown.map(([state]) => state), ['complete', 'retrying', 'retrying', 'recovered', 'complete'])
  assert.ok(page.shown.every(([, ...labels]) => labels.join() === 'Files,Mail'))
})

test('the pauses grow, the attempts end, and only a reload starts new ones', async t => {
  const page = follow(t, [partial(mail)])
  await page.list.reload()
  for (const [index, pause] of retryPauses.entries()) {
    assert.ok(index === 0 || pause > retryPauses[index - 1])
    await page.pass(pause - 1)
    assert.equal(page.reads(), index + 1)
    await page.pass(1)
    assert.equal(page.reads(), index + 2)
  }
  assert.deepEqual(page.shown.at(-1), ['unavailable', 'Mail'])
  await page.pass(10 * refreshEvery)
  assert.equal(page.reads(), retryPauses.length + 1)
  await page.list.reload()
  assert.deepEqual(page.shown.at(-1), ['retrying', 'Mail'])
})

test('a refused read shows no application', async t => {
  const page = follow(t, [complete(files), refused(403)])
  await page.list.reload()
  await page.pass(refreshEvery)
  assert.deepEqual(page.shown.at(-1), ['retrying'])
})

test('a hidden page waits, simultaneous reads are one, and a closed page stops', async t => {
  let hidden = true
  const page = follow(t, [complete(files)], () => hidden)
  await Promise.all([page.list.reload(), page.list.reload()])
  assert.equal(page.reads(), 1)
  await page.pass(refreshEvery)
  assert.equal(page.reads(), 1)
  hidden = false
  await page.pass(1000)
  assert.equal(page.reads(), 2)
  page.list.stop()
  await page.pass(refreshEvery)
  assert.equal(page.reads(), 2)
})
