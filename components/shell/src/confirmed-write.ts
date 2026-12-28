import {ApiError} from '../../sdk-typescript/src/transport.ts'
import {pause, transportRetryDelay} from './catalog-refresh.ts'

/** A save failed, and it or an earlier attempt may still have been stored. `failure` is the last answer. */
export class UnconfirmedWrite extends Error {
  readonly failure: unknown
  constructor(failure: unknown) {
    super('The save could not be confirmed.')
    this.failure = failure
  }
  get status(): number | undefined { return this.failure instanceof ApiError ? this.failure.status : undefined }
}

/**
 * Send a save again when its answer leaves open whether it was stored. The Gateway waits two seconds; on a busy disk
 * the commit can take longer, so the person would see an error for a value that is stored. `write` must send the same
 * request with the same idempotency key each time, which makes it one change.
 *
 * After an open answer a conflict is open too: a repeat that arrives while the first commit is still running is
 * compared with the revision this very save is about to change. The next repeat then finds the stored answer.
 *
 * `unanswered` also repeats a save that got no answer at all. `open` says that the person repeats a save that stayed
 * unconfirmed. After three attempts the last failure is thrown, as an UnconfirmedWrite if the save may be stored.
 */
export async function confirmedWrite<T>(write: () => Promise<T>, signal: AbortSignal,
  {unanswered = false, open = false}: {unanswered?: boolean, open?: boolean} = {}): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await write()
    } catch (failure) {
      const status = failure instanceof ApiError ? failure.status : 0
      const repeat = status === 503 || open && status === 409 || unanswered && failure instanceof ApiError && status === 0
      open ||= status === 0 || status >= 500
      if (signal.aborted || !repeat || attempt === 3 || !await pause(transportRetryDelay, signal)) {
        throw open ? new UnconfirmedWrite(failure) : failure
      }
    }
  }
}
