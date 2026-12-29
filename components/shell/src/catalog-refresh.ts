export interface CatalogEntry { pluginId: string; entryDigest: string | null }

/**
 * Wait before the single transport retry. Chromium reports `ERR_NETWORK_CHANGED` for every request issued while a
 * host link change settles: in run 50421533401 a retry issued 19 ms after the first failure hit the same window.
 * 500 ms clears that window. If the caller's limit ends during the wait, the request fails without a retry.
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
 * Run a request, retrying it once after a transport failure: fetch rejected with a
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
 * What a catalog means for the modules that this page has loaded (`loaded`: plugin ID to entry digest). "no" when one of
 * them is withdrawn or has another release: a module cannot be unloaded, so the page must be reloaded. "unknown" when
 * only the check of a loaded module did not finish (`unchecked`). A withdrawal counts, whatever is unknown about another.
 */
export function judgeCatalog(catalog: {applications: CatalogEntry[]; unchecked?: string[]},
  loaded: ReadonlyMap<string, string>): 'yes' | 'no' | 'unknown' {
  const missing = [...loaded].filter(([plugin, digest]) => !catalog.applications.some(app =>
    app.pluginId === plugin && app.entryDigest === digest))
  if (missing.some(([plugin]) => !catalog.unchecked?.includes(plugin))) return 'no'
  return missing.length ? 'unknown' : 'yes'
}
