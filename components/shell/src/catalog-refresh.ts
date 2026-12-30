import {ApiError} from '../../sdk-typescript/src/transport.ts'

export interface CatalogEntry { pluginId: string; entryDigest: string | null }

export type CatalogRefresh<T> =
  | {status: 'ready'; catalog: T}
  | {status: 'reload'}
  | {status: 'failed'; failure: unknown}

/**
 * Wait before the single transport retry. Chromium reports `ERR_NETWORK_CHANGED` for every request issued while a
 * host link change settles: in run 50421533401 a retry issued 19 ms after the first failure hit the same window.
 * 500 ms clears that window. A transport failure arrives almost at once, so the retry keeps most of the 1.8 s
 * refresh budget; if the budget ends during the wait, the refresh fails without a retry.
 */
export const transportRetryDelay = 500

export function pause(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise(resolve => {
    const done = (completed: boolean) => { clearTimeout(timer); signal.removeEventListener('abort', aborted); resolve(completed) }
    const aborted = () => done(false)
    const timer = setTimeout(() => done(true), ms)
    signal.addEventListener('abort', aborted, {once: true})
  })
}

/**
 * Run a periodic confirmation request, retrying it once after a transport failure: fetch rejected with a
 * TypeError and no response, such as Chromium's ERR_NETWORK_CHANGED or a reset connection. The retry waits
 * `transportRetryDelay` and then uses the same signal, so the wait and the retry share the original budget. A
 * timeout or abort, before or during the wait, is not retried, because the budget is spent. Any HTTP response, a
 * refused one included, is never retried.
 */
export async function retryTransportOnce<T>(load: (signal: AbortSignal) => Promise<T>, signal: AbortSignal): Promise<T> {
  try {
    return await load(signal)
  } catch (failure) {
    if (signal.aborted || !(failure instanceof TypeError)) throw failure
    if (!await pause(transportRetryDelay, signal)) throw failure
    return await load(signal)
  }
}

/** How long a confirmation may take. */
export const confirmationLimit = 1800
const look = 200
const standstill = 250

/**
 * Ends its signal after `limit`. Only if the page itself stood still at that moment, or until just before it, is
 * `stoodStill` true: a timer was clearly late, so an answer may be there that nobody could read.
 */
function timeLimit(parent: AbortSignal, limit: number) {
  const controller = new AbortController()
  const end = performance.now() + limit
  const question = {signal: AbortSignal.any([parent, controller.signal]), stoodStill: false, stop: () => clearTimeout(timer)}
  let due = 0
  let moved = -Infinity
  let timer: ReturnType<typeof setTimeout>
  const wait = (now: number) => {
    due = Math.min(now + look, end)
    timer = setTimeout(check, due - now)
  }
  const check = () => {
    const now = performance.now()
    if (now - due >= standstill) moved = now
    if (now < end) return wait(now)
    question.stoodStill = now - moved < look
    controller.abort(new DOMException('No answer in time', 'TimeoutError'))
  }
  wait(end - limit)
  return question
}

/**
 * Ask for a confirmation within `limit`. If the page itself stood still when the time ran out, for example because an
 * application was busy for seconds, that says nothing about the server. Then the question is asked again, once and with
 * a new limit. The first answer is not used: a withdrawal may have come after it. Every answer counts as it is, and a
 * server that does not answer gets no second question.
 */
export async function askForConfirmation<T>(load: (signal: AbortSignal) => Promise<T>, signal: AbortSignal, limit = confirmationLimit): Promise<T> {
  for (let again = false; ; again = true) {
    const question = timeLimit(signal, limit)
    try {
      return await retryTransportOnce(load, question.signal)
    } catch (failure) {
      if (again || signal.aborted || failure instanceof ApiError || !question.stoodStill) throw failure
    } finally {
      question.stop()
    }
  }
}

/**
 * Refresh the application catalog for the mounted modules (`loaded`: plugin ID to entry digest). If the catalog
 * cannot be confirmed while a module is mounted, or no longer serves a mounted module at its digest, the caller
 * must reload. An application that this answer names as waiting, at exactly this digest, is no reason to reload: it hangs,
 * and the member may still use it. It is not in the catalog, so it is neither shown nor mounted.
 */
export async function refreshCatalog<T extends {applications: CatalogEntry[]; waiting?: unknown}>(
  load: (signal: AbortSignal) => Promise<T>, signal: AbortSignal, loaded: ReadonlyMap<string, string>, limit = confirmationLimit
): Promise<CatalogRefresh<T>> {
  let catalog: T
  try {
    catalog = await askForConfirmation(load, signal, limit)
  } catch (failure) {
    return loaded.size ? {status: 'reload'} : {status: 'failed', failure}
  }
  const waiting: Partial<CatalogEntry>[] = Array.isArray(catalog.waiting) ? catalog.waiting : []
  if ([...loaded].some(([plugin, digest]) => ![...catalog.applications, ...waiting].some(app =>
    app?.pluginId === plugin && app.entryDigest === digest))) return {status: 'reload'}
  return {status: 'ready', catalog}
}
