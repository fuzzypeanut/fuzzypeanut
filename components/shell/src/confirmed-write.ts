import {ApiError} from '../../sdk-typescript/src/transport.ts'
import {pause, transportRetryDelay} from './catalog-refresh.ts'

/**
 * Send a save again when its answer leaves open whether it was stored. The Gateway waits two seconds; on a busy disk
 * the commit can take longer, so the person would see an error for a value that is stored. `write` must send the same
 * request with the same idempotency key each time, which makes it one change. `unanswered` also repeats a save that
 * got no answer at all. After three attempts the last failure is thrown.
 */
export async function confirmedWrite<T>(write: () => Promise<T>, signal: AbortSignal, unanswered = false): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await write()
    } catch (failure) {
      const open = failure instanceof ApiError && (failure.status === 503 || unanswered && failure.status === 0)
      if (signal.aborted || !open || attempt === 3 || !await pause(transportRetryDelay, signal)) throw failure
    }
  }
}

/** Whether a save that failed for good may still have been stored. */
export function unconfirmed(failure: unknown): boolean {
  return !(failure instanceof ApiError) || failure.status === 0 || failure.status >= 500
}
