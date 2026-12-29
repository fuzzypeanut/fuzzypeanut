import assert from 'node:assert/strict'
import {afterEach, beforeEach, test} from 'node:test'
import {Confirmation, confirmedFor, firstLimit, unanswered, wakingClock} from '../src/confirmation.ts'
import {ApiError} from '../../sdk-typescript/src/transport.ts'

// A false clock. Timers run only when a test lets time pass, so the seconds below are exact.
const real = {setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout}
let now, timers, running, random
const settle = () => new Promise(resolve => setImmediate(resolve))
beforeEach(() => {
  now = random = 0
  timers = new Map()
  let id = 0
  globalThis.setTimeout = (run, wait) => { timers.set(++id, {run, at: now + wait}); return id }
  globalThis.clearTimeout = timer => { timers.delete(timer) }
})
afterEach(() => { running?.question.stop(); Object.assign(globalThis, real) })

async function pass(ms) {
  const end = now + ms
  for (;;) {
    await settle()
    const [id, next] = [...timers].sort((a, b) => a[1].at - b[1].at)[0] ?? []
    if (!next || next.at > end) break
    timers.delete(id)
    now = Math.max(now, next.at)
    next.run()
  }
  now = end
  await settle()
}
/** Time without any timer: the computer sleeps, or the browser holds a hidden page. */
async function sleep(ms) { now += ms; await settle() }

/** Answers: [milliseconds, value or Error]; nothing means that no answer ever comes. */
function start(...answers) {
  const events = [], asked = []
  let open = 0, most = 0
  const question = new Confirmation({
    now: () => now, interval: () => 2000, random: () => random, pause: value => value.pause,
    ask: signal => new Promise((resolve, reject) => {
      const [after, answer] = answers.shift() ?? []
      asked.push(now)
      most = Math.max(most, ++open)
      let ended = false
      const end = run => { if (!ended) { ended = true; open--; run() } }
      signal.addEventListener('abort', () => end(() => reject(signal.reason)))
      if (after !== undefined) setTimeout(() => end(() => answer instanceof Error ? reject(answer) : resolve(answer)), after)
    }),
    judge: value => value.pause ? 'unknown' : value,
    yes: () => events.push(['yes', now]),
    lost: failure => { events.push(['lost', now, failure]); question.stop() },
    putAway: () => { events.push(['away', now]); return () => events.push(['back', now]) }
  })
  running = {question, events, asked, most: () => most, names: () => events.map(([name]) => name),
    lost: () => events.find(([name]) => name === 'lost')?.[1]}
  question.run()
  return running
}
const network = () => new TypeError('Failed to fetch')

test('an answered page asks with a pause and one question at a time', async () => {
  const page = start(...Array(20).fill([100, 'yes']))
  await pass(20_000)
  assert.deepEqual(page.asked.slice(0, 4), [0, 2000, 4000, 6000])
  assert.equal(page.most(), 1)
  assert.equal(page.lost(), undefined)
})

test('without any later answer the page is lost 4.5 seconds after the start of the confirmed question', async () => {
  const page = start([900, 'yes'])
  await pass(20_000)
  assert.equal(page.lost(), confirmedFor)
  assert.deepEqual(page.asked, [0, 2000, 3000], 'one question beside the one that hangs, and no third')
  assert.equal(page.most(), 2)
})

test('a slow yes counts from the start of its question, not from its arrival', async () => {
  const page = start([1700, 'yes'])
  await pass(20_000)
  assert.equal(page.lost(), confirmedFor)
})

test('a slow answer keeps the page open', async () => {
  const page = start([100, 'yes'], [2400, 'yes'], [100, 'yes'], [100, 'yes'], [100, 'yes'], [100, 'yes'])
  await pass(8000)
  assert.equal(page.lost(), undefined)
})

test('a second question saves the page when the first hangs', async () => {
  const page = start([100, 'yes'], [], [100, 'yes'], ...Array(9).fill([100, 'yes']))
  await pass(10_000)
  assert.equal(page.lost(), undefined)
  assert.deepEqual(page.asked.slice(0, 4), [0, 2000, 3000, 5000])
})

test('the yes of the older question does not end the younger one', async () => {
  const page = start([100, 'yes'], [1200, 'yes'], [300, 'no'])
  await pass(10_000)
  assert.equal(page.lost(), 3300)
  assert.equal(page.asked.length, 3)
})

test('a refusal acts at once, and an older yes never overrides it', async () => {
  const page = start([100, 'yes'], [1500, 'yes'], [100, 'no'])
  await pass(10_000)
  assert.equal(page.lost(), 3100)
  assert.deepEqual(page.names(), ['yes', 'lost'])
})

test('a refusal of the older question acts at once while a younger one is open', async () => {
  const page = start([100, 'yes'], [1100, new ApiError(403)], [2000, 'yes'])
  await pass(10_000)
  assert.equal(page.lost(), 3100)
})

for (const failure of [network(), new ApiError(500), new ApiError(503), new DOMException('', 'TimeoutError')]) {
  test(`${failure.name} ${failure.status ?? ''} waits for the deadline and then counts as lost`, async () => {
    const page = start([100, 'yes'], ...Array(20).fill([50, failure]))
    await pass(20_000)
    assert.equal(page.lost(), confirmedFor)
    assert.deepEqual(page.asked, [0, 2000, 3400, 4150], 'twice more before the end')
    assert.equal(page.most(), 1)
  })
}

test('pages whose questions failed at the same moment do not ask again together', async () => {
  const asked = []
  for (const chance of [0, 0.4, 0.99]) {
    random = chance
    now = 0
    const page = start([100, 'yes'], ...Array(20).fill([50, new ApiError(503)]))
    await pass(10_000)
    asked.push(page.asked.slice(2))
    assert.equal(page.lost(), confirmedFor, 'the end stays the same')
  }
  assert.deepEqual(asked, [[3400, 4150], [3340, 4090], [3251.5, 4001.5]])
})

test('a server that stays full does not postpone the end', async () => {
  random = 0.99
  const page = start([100, 'yes'], ...Array(20).fill([50, full(1)]))
  await pass(20_000)
  assert.equal(page.lost(), confirmedFor)
  assert.equal(page.most(), 1)
})

test('a pause that is not a time does not keep the timer busy', async () => {
  for (const seconds of [NaN, Infinity, -1, 'soon']) {
    now = 0
    timers.clear()
    const page = start([100, 'yes'], ...Array(20).fill([50, full(seconds)]))
    await pass(20_000)
    assert.deepEqual(page.asked, [0, 2000, 3400, 4150], String(seconds))
    assert.equal(page.lost(), confirmedFor)
  }
})

test('a late question goes out also when a full server has another one open', async () => {
  const page = start([100, 'yes'], [1500, full(1)], [], [100, 'yes'])
  await pass(4400)
  assert.deepEqual(page.asked, [0, 2000, 3000, 3500])
  assert.equal(page.lost(), undefined)
})

test('a short outage loses no page, whenever it begins, however it shows, and also with slow answers after it', async () => {
  for (const [outage, after] of [[2000, 100], [1000, 900]]) for (const seconds of [undefined, 1]) for (const delay of [20, 300, 2000]) for (const chance of [0, 0.5, 0.99])
    for (let begin = 4000; begin < 6200; begin += 100) {
      now = 0
      random = chance
      timers.clear()
      let lost
      const question = new Confirmation({
        now: () => now, interval: () => 2000, random: () => random, judge: value => value, yes: () => {}, putAway: () => () => {},
        ask: () => {
          const down = now >= begin && now < begin + outage
          const wait = down ? delay : now < begin ? 100 : after
          return new Promise((resolve, reject) => setTimeout(() => down ? reject(full(seconds)) : resolve('yes'), wait))
        },
        lost: () => { lost = now; question.stop() }
      })
      question.run()
      await pass(begin + 7000)
      question.stop()
      assert.equal(lost, undefined, `${outage} ms from ${begin}, failures after ${delay} ms, answers after it ${after} ms, chance ${chance}, Retry-After ${seconds}`)
    }
})

test('after a loss the usual pause holds again, also when the page stays', async () => {
  const asked = []
  const question = new Confirmation({
    now: () => now, interval: () => 2000, random: () => 0, judge: value => value, yes: () => {}, putAway: () => () => {}, lost: () => {},
    ask: () => { asked.push(now); return asked.length === 1 ? Promise.resolve('yes') : new Promise(() => {}) }
  })
  question.run()
  await pass(confirmedFor + 2100)
  question.stop()
  assert.deepEqual(asked, [0, 2000, 3000, confirmedFor + 2000])
})

test('slow answers do not lead to more questions', async () => {
  const page = start([100, 'yes'], ...Array(20).fill([2300, 'yes']))
  await pass(9100)
  assert.deepEqual(page.asked, [0, 2000, 3000, 5000, 7000, 9000])
})

test('one failed answer costs nothing', async () => {
  const page = start([100, 'yes'], [50, new ApiError(503)], ...Array(9).fill([100, 'yes']))
  await pass(9000)
  assert.equal(page.lost(), undefined)
})

test('an unchecked application waits for the deadline, and a later yes keeps it', async () => {
  const lost = start([100, 'yes'], ...Array(20).fill([50, 'unknown']))
  await pass(20_000)
  assert.equal(lost.lost(), confirmedFor)
  now = 0
  const kept = start([100, 'yes'], [50, 'unknown'], ...Array(9).fill([100, 'yes']))
  await pass(9000)
  assert.equal(kept.lost(), undefined)
})

for (const failure of [new ApiError(401), new ApiError(403), new ApiError(404), new SyntaxError('Unexpected token')]) {
  test(`${failure.name} ${failure.status ?? ''} acts at once`, async () => {
    const page = start([100, 'yes'], [50, failure])
    await pass(10_000)
    assert.equal(page.lost(), 2050)
    assert.equal(page.events.at(-1)[2], failure)
  })
}

const full = seconds => new ApiError(503, undefined, undefined, undefined, undefined, undefined, seconds)

test('a full server gets one question at a time', async () => {
  const page = start([100, 'yes'], [100, full(1)])
  await pass(20_000)
  assert.deepEqual(page.asked, [0, 2000, 3400, 4150], 'only the late question goes beside the one that hangs')
  assert.equal(page.most(), 2)
  assert.equal(page.lost(), confirmedFor)
})

test('a full server is not asked before the time it named, but for the late questions', async () => {
  const page = start([100, 'yes'], [100, full(2)], [100, 'yes'])
  await pass(4400)
  assert.deepEqual(page.asked, [0, 2000, 3400])
  assert.equal(page.lost(), undefined)
})

test('full servers are not asked by all pages at the same moment, and a catalog can say it too', async () => {
  random = 0.5
  const page = start([100, 'yes'], [100, full(1)])
  await pass(4400)
  assert.deepEqual(page.asked, [0, 2000, 3325, 4075])
  page.question.stop()
  now = 0
  const catalog = start([100, 'yes'], [100, {pause: 1}])
  await pass(4400)
  assert.deepEqual(catalog.asked, [0, 2000, 3325, 4075])
})

test('a yes that is still on its way does not shorten the pause of a full server', async () => {
  const page = start([100, 'yes'], [1500, 'yes'], [100, full(3)], [100, 'yes'])
  await pass(6500)
  assert.deepEqual(page.asked, [0, 2000, 3000, 3400, 6100], 'one late question, and then the pause')
})

test('a withdrawal is acted on within 5 seconds, whenever it is committed and however slow the answers are', async () => {
  // The service reads its state at any moment between the question and the answer. The worst is at once.
  for (const delay of [10, 400, 999, 1001, 1700, 2500, 4000]) for (let commit = 0; commit < 6000; commit += 250) {
    now = 0
    timers.clear()
    let lost
    const question = new Confirmation({
      now: () => now, interval: () => 2000, judge: value => value, yes: () => {}, putAway: () => () => {},
      ask: () => { const value = now > commit ? 'no' : 'yes'; return new Promise(resolve => setTimeout(() => resolve(value), now ? delay : 10)) },
      lost: () => { lost = now; question.stop() }
    })
    question.run()
    await pass(commit + 6000)
    assert.ok(lost - commit <= confirmedFor, `answers after ${delay} ms, withdrawn at ${commit}: ${lost}`)
  }
})

test('after a sleep the page is out of sight before it asks, and comes back with a yes', async () => {
  const page = start([100, 'yes'], [100, 'yes'], [100, 'yes'])
  await pass(200)
  await sleep(3_600_000)
  page.question.run()
  assert.deepEqual(page.names(), ['yes', 'away'])
  assert.equal(page.asked.length, 2)
  await pass(100)
  assert.deepEqual(page.names(), ['yes', 'away', 'yes', 'back'])
})

test('putting the page away can call the question again, as Chromium does when the focus leaves a frame', async () => {
  const events = []
  let asked = 0
  const question = new Confirmation({
    now: () => now, interval: () => 2000, judge: value => value, yes: () => {}, lost: () => events.push('lost'),
    ask: () => { asked++; return new Promise(resolve => setTimeout(() => resolve('yes'), 100)) },
    putAway: () => { events.push('away'); question.run(); return () => events.push('back') }
  })
  question.run()
  await pass(200)
  await sleep(3_600_000)
  question.run()
  await pass(200)
  assert.deepEqual(events, ['away', 'back'])
  assert.equal(asked, 2)
  await sleep(3_600_000)
  question.sleep()
  await pass(200)
  assert.deepEqual(events, ['away', 'back', 'away', 'back'])
  question.stop()
})

test('after a sleep a refusal loses the page without showing it again', async () => {
  const page = start([100, 'yes'], [100, 'no'])
  await pass(200)
  await sleep(3_600_000)
  await pass(100)
  assert.deepEqual(page.names(), ['yes', 'away', 'lost', 'back'], 'withdrawn before the page returns')
})

test('after a sleep without an answer the page stays out of sight and is lost after 4.5 seconds', async () => {
  const page = start([100, 'yes'], ...Array(20).fill([10, network()]))
  await pass(200)
  await sleep(60_000)
  const woke = now
  await pass(20_000)
  assert.deepEqual(page.names(), ['yes', 'away', 'lost', 'back'])
  assert.equal(page.lost(), woke + confirmedFor)
})

test('a yes that was on its way during the sleep is not believed', async () => {
  const page = start([100, 'yes'], [200, 'yes'], [100, 'no'])
  await pass(2100)
  // The answer comes before any other timer.
  for (const [id, timer] of timers) if (timer.at !== 2200) timers.delete(id)
  await sleep(60_000)
  await pass(0)
  assert.deepEqual(page.names(), ['yes', 'away'])
  await pass(200)
  assert.deepEqual(page.names(), ['yes', 'away', 'lost', 'back'])
})

test('a sleep that ends just after the deadline is a sleep, not a lost page', async () => {
  const page = start([100, 'yes'], [100, 'yes'])
  await pass(600)
  await sleep(confirmedFor + 100 - 600)
  page.question.run()
  assert.deepEqual(page.names(), ['yes', 'away'])
  await pass(100)
  assert.deepEqual(page.names(), ['yes', 'away', 'yes', 'back'])
})

test('a question goes out of sight and asks when another one found the sleep', async () => {
  const page = start([100, 'yes'], [], [100, 'yes'])
  await pass(2500)
  page.question.sleep()
  page.question.sleep()
  assert.deepEqual(page.names(), ['yes', 'away'])
  assert.deepEqual(page.asked, [0, 2000, 2500], 'the answer to the question from before the sleep is not waited for')
  await pass(100)
  assert.deepEqual(page.names(), ['yes', 'away', 'yes', 'back'])
  const unconfirmed = start([])
  unconfirmed.question.sleep()
  assert.deepEqual(unconfirmed.names(), [], 'nothing is shown yet that could be withdrawn')
  unconfirmed.question.stop()
})

test('a hidden page whose timers run once a minute is not lost', async () => {
  const page = start(...Array(20).fill([100, 'yes']))
  await pass(200)
  for (let minute = 0; minute < 5; minute++) {
    timers.clear()
    await sleep(60_000)
    page.question.run()
    await pass(100)
  }
  assert.equal(page.lost(), undefined)
  assert.equal(page.asked.length, 6)
})

test('before the first yes one failure or 1.8 seconds end the question, and it is asked again', async () => {
  const events = []
  let asked = 0
  const question = new Confirmation({
    now: () => now, interval: () => 2000, judge: () => 'yes', yes: () => events.push('yes'), putAway: () => assert.fail(),
    ask: () => asked++ ? asked === 2 ? Promise.reject(network()) : Promise.resolve('yes') : new Promise(() => {}),
    lost: () => events.push(now)
  })
  question.run()
  await pass(6000)
  question.stop()
  assert.deepEqual(events.slice(0, 3), [firstLimit, firstLimit + 2000, 'yes'])
})

test('nothing runs after the end', async () => {
  const page = start([100, 'yes'])
  await pass(200)
  page.question.stop()
  await pass(20_000)
  page.question.run()
  assert.equal(page.asked.length, 1)
  assert.equal(timers.size, 0)
})

test('the clock counts a sleep whichever of the two clocks stood still, and never goes back', () => {
  let steady = 0, wall = 0
  const clock = wakingClock(() => steady, () => wall)
  steady = wall = 1000
  assert.equal(clock(), 1000)
  wall += 60_000
  assert.equal(clock(), 61_000)
  steady += 60_000
  assert.equal(clock(), 121_000)
  wall -= 3_600_000
  assert.equal(clock(), 121_000)
})

test('only a missing answer is no answer', () => {
  for (const failure of [network(), new ApiError(500), new ApiError(503), new DOMException('', 'AbortError')]) assert.ok(unanswered(failure))
  for (const failure of [new ApiError(400), new ApiError(401), new ApiError(404), new SyntaxError(), undefined]) assert.ok(!unanswered(failure))
})
