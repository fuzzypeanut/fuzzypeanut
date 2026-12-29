import {ApiError} from '../../sdk-typescript/src/transport.ts'

/**
 * How long a "yes" counts, from the START of its question. The answer was found after that moment, so a withdrawal that
 * was committed later shows within this time. It leaves half a second of the five that docs/security.md promises.
 */
export const confirmedFor = 4500
/** A question without an answer gets one more beside it after this time. */
export const askAgainAfter = 1000
/**
 * The last question before the deadline goes out this long before it, and up to 250 ms earlier at random. It decides
 * whether a page outlives a short outage, such as a restart of a service. The later it goes out, the longer the outage
 * can be, but its answer must still have time to come: a little more than the last yes took.
 */
export const lastQuestion = (answered: number): number => Math.min(1000, Math.max(250, 100 + answered * 1.2))
/** A repeated question that would go out this shortly before the last one is left to the last one. */
const besideLast = 1400
/** The first question of a page, before anything is shown, has this long. */
export const firstLimit = 1800
/** Past the deadline by more than this, the page did not run: the computer slept, or the browser held a hidden page. */
export const asleepAfter = 500
/** The clock is looked at this often, because timers stand still while a computer sleeps. */
const tick = 500

/**
 * A clock that only goes forward and also counts the time in which the computer slept. Browsers differ in whether
 * performance.now() does.
 */
export function wakingClock(steady = () => performance.now(), wall = () => Date.now()): () => number {
  let last = steady(), date = wall(), total = 0
  return () => {
    const now = steady(), today = wall()
    const passed = now - last, slept = today - date
    total += slept > passed + 100 ? slept : passed
    last = now
    date = today
    return total
  }
}

/** Whether a failed question got no answer. Everything else is an answer, an unreadable one included. */
export function unanswered(failure: unknown): boolean {
  if (failure instanceof ApiError) return failure.status >= 500
  return failure instanceof TypeError ||
    failure instanceof DOMException && ['TimeoutError', 'AbortError', 'NetworkError'].includes(failure.name)
}

export interface Rules<T> {
  ask: (signal: AbortSignal) => Promise<T>
  /** What an answer means. "unknown" counts like no answer. */
  judge: (value: T) => 'yes' | 'no' | 'unknown'
  /** The pause between the start of an answered question and the next one. */
  interval: () => number
  yes: (value: T) => void
  /** Refused, never confirmed, or not confirmed in time. The caller withdraws what the question stood for, at once. */
  lost: (failure: unknown) => void
  /** Takes the page out of sight, and returns what brings it back. Used only after a sleep. */
  putAway: () => () => void
  /** The seconds that an answer other than yes asks to wait, when a server was full. */
  pause?: (value: T) => number | undefined
  now?: () => number
  random?: () => number
}

interface Question { start: number; end: AbortController }

/**
 * Asks again and again whether something may stay open, with one deadline: `confirmedFor` after the start of the last
 * question that was answered with yes. A refusal acts at once. No answer waits for the deadline, while at most two
 * questions are open.
 */
export class Confirmation<T> {
  readonly #rules: Rules<T>
  readonly #now: () => number
  #open: Question[] = []
  /** The start of the last question that was answered with yes. */
  #confirmed: number | undefined
  #next: number
  /** The server refused for want of a place: until it has answered again, only the last question goes out beside another. */
  #full = false
  /** Not before this time, as such a server demanded. Only the last question before the deadline does not wait for it. */
  #hold = 0
  /** When the last question before the deadline is due. */
  #last = Infinity
  /** How long the last yes took. */
  #took = 0
  /** How many questions failed since the last yes. */
  #failed = 0
  #away: {since: number; back: () => void} | undefined
  #timer: ReturnType<typeof setTimeout> | undefined
  #stopped = false
  /** When the clock was looked at last. */
  #seen: number

  constructor(rules: Rules<T>) {
    this.#rules = rules
    this.#now = rules.now ?? wakingClock()
    this.#next = this.#seen = this.#now()
  }

  /** Another question of this page found that the page slept. This one then goes out of sight and asks with it. */
  sleep(): void {
    if (this.#stopped || this.#away || this.#confirmed === undefined) return
    this.#hide(this.#now())
    this.run()
  }

  /** Does what is due now. Also called when the page is shown again. */
  run = (): void => {
    if (this.#stopped) return
    clearTimeout(this.#timer)
    const now = this.#now()
    if (this.#overdue(now)) return
    if (now >= this.#next && this.#room() || now >= this.#last && this.#room(true)) this.#ask(now)
    this.#timer = setTimeout(this.run, Math.max(0, Math.min(tick, this.#due() - now)))
  }

  /** Whether the time was up and the page lost. After a sleep the page is only put out of sight. */
  #overdue(now: number): boolean {
    const stood = now - this.#seen > tick + asleepAfter
    this.#seen = now
    if (this.#away) {
      if (now < this.#away.since + confirmedFor) return false
    } else if (this.#confirmed !== undefined && now >= this.#confirmed + confirmedFor) {
      if (stood || now >= this.#confirmed + confirmedFor + asleepAfter) {
        this.#hide(now)
        return false
      }
    } else if (this.#confirmed !== undefined || !this.#open.length || now < this.#open[0].start + firstLimit) return false
    this.#lose(timedOut())
    return true
  }

  /** Nobody asked in time. Out of sight first, then ask: what was open may have been withdrawn long ago. */
  #hide(now: number): void {
    this.#drop()
    this.#next = now
    this.#last = this.#lastBefore(now + confirmedFor)
    this.#failed = 0
    // Before the page is put away: that moves the focus, and the browser can call `run` in the middle of it.
    const away = {since: now, back: () => {}}
    this.#away = away
    const back = this.#rules.putAway()
    if (this.#away === away) away.back = back
    else back()
  }

  stop(): void {
    this.#stopped = true
    clearTimeout(this.#timer)
    this.#drop()
    this.#return()
  }

  #chance(): number { return (this.#rules.random ?? Math.random)() }

  /** The deadlines of the pages differ already, so a short spread is enough. */
  #lastBefore(deadline: number): number { return deadline - lastQuestion(this.#took) - this.#chance() * 250 }

  /** The last question may go beside another one also when the server is full: without it the page is lost. */
  #room(last = false): boolean {
    return this.#open.length < (this.#confirmed === undefined || this.#full && !last ? 1 : 2)
  }

  #due(): number {
    const due = [Infinity]
    if (this.#away) due.push(this.#away.since + confirmedFor)
    else if (this.#confirmed !== undefined) due.push(this.#confirmed + confirmedFor)
    else if (this.#open.length) due.push(this.#open[0].start + firstLimit)
    if (this.#room()) due.push(this.#next)
    if (this.#room(true)) due.push(this.#last)
    return Math.min(...due)
  }

  #ask(now: number): void {
    const question = {start: now, end: new AbortController()}
    this.#open.push(question)
    this.#next = now + askAgainAfter
    if (now >= this.#last) this.#last = Infinity
    this.#rules.ask(question.end.signal).then(value => this.#answered(question, {value}), failure => this.#answered(question, {failure}))
  }

  #answered(question: Question, result: {value: T} | {failure: unknown}): void {
    // First what the time demands: after a sleep an old answer can come before any timer.
    const now = this.#now()
    if (this.#stopped || this.#overdue(now)) return
    if (!this.#open.includes(question)) return this.run()
    let verdict: 'yes' | 'no' | 'unknown'
    if ('value' in result) verdict = this.#rules.judge(result.value)
    else verdict = unanswered(result.failure) ? 'unknown' : 'no'
    // Before the first yes nothing is open that could wait for a better answer.
    if (verdict === 'no' || verdict === 'unknown' && this.#confirmed === undefined) {
      return this.#lose('failure' in result ? result.failure : undefined)
    }
    if (verdict === 'yes' && now < question.start + confirmedFor && 'value' in result) {
      this.#confirmed = question.start
      // An older question can only bring an older answer. A younger one goes on: it is the next question already.
      for (const other of this.#open) if (other.start < question.start) other.end.abort()
      this.#open = this.#open.filter(other => other.start > question.start)
      const newest = this.#open.at(-1)?.start ?? question.start
      this.#full = false
      this.#failed = 0
      this.#took = now - question.start
      const usual = Math.max(now + (this.#open.length ? 0 : askAgainAfter), newest + this.#rules.interval())
      this.#next = Math.max(this.#hold, usual)
      // Slow answers must not lead to more questions.
      this.#last = Math.max(this.#lastBefore(question.start + confirmedFor), usual)
      this.#rules.yes(result.value)
      this.#return()
    } else {
      this.#open = this.#open.filter(other => other !== question)
      const pause = 'value' in result ? this.#rules.pause?.(result.value)
        : result.failure instanceof ApiError ? result.failure.retryAfter : undefined
      // Soon at first, for a failure that is over at once, then later. At random, so that pages whose questions failed
      // together, for example when a service stopped, do not ask again together.
      let next = now + (++this.#failed + this.#chance()) * 500
      // Whatever a server sent: something that is not a number would keep the timer spinning.
      if (typeof pause === 'number' && pause >= 0 && Number.isFinite(pause)) {
        this.#full = true
        this.#hold = now + (pause + this.#chance() / 2) * 1000
      }
      next = Math.max(next, this.#hold)
      if (this.#open.length) next = Math.max(next, this.#next)
      this.#next = next > this.#last - besideLast ? Infinity : next
    }
    this.run()
  }

  #lose(failure: unknown): void {
    this.#drop()
    this.#confirmed = undefined
    this.#last = Infinity
    this.#failed = 0
    this.#next = this.#now() + this.#rules.interval()
    this.#rules.lost(failure)
    this.#return()
    this.run()
  }

  #drop(): void {
    const open = this.#open
    this.#open = []
    for (const question of open) question.end.abort()
  }

  #return(): void {
    const away = this.#away
    this.#away = undefined
    away?.back()
  }
}

const timedOut = () => new DOMException('No answer in time', 'TimeoutError')
