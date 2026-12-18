export interface CatalogEntry { pluginId: string; entryDigest: string | null }

export type CatalogRefresh<T> =
  | {status: 'ready'; catalog: T}
  | {status: 'reload'}
  | {status: 'failed'; failure: unknown}

/**
 * Run a periodic confirmation request, retrying it once after a transport failure: fetch rejected with a
 * TypeError and no response, such as Chromium's ERR_NETWORK_CHANGED or a reset connection. The retry uses the
 * same signal, so it shares the original budget. A timeout or abort is not retried, because the budget is spent.
 * Any HTTP response, a refused one included, is never retried.
 */
export async function retryTransportOnce<T>(load: (signal: AbortSignal) => Promise<T>, signal: AbortSignal): Promise<T> {
  try {
    return await load(signal)
  } catch (failure) {
    if (signal.aborted || !(failure instanceof TypeError)) throw failure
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
