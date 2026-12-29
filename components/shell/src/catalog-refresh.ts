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

/**
 * Refresh the application catalog for the mounted modules (`loaded`: plugin ID to entry digest). If the catalog
 * cannot be confirmed while a module is mounted, or no longer serves a mounted module at its digest, the caller
 * must reload.
 */
export async function refreshCatalog<T extends {applications: CatalogEntry[]}>(
  load: (signal: AbortSignal) => Promise<T>, signal: AbortSignal, loaded: ReadonlyMap<string, string>
): Promise<CatalogRefresh<T>> {
  let catalog: T
  try {
    catalog = await retryTransportOnce(load, signal)
  } catch (failure) {
    return loaded.size ? {status: 'reload'} : {status: 'failed', failure}
  }
  if ([...loaded].some(([plugin, digest]) => !catalog.applications.some(app =>
    app.pluginId === plugin && app.entryDigest === digest))) return {status: 'reload'}
  return {status: 'ready', catalog}
}
