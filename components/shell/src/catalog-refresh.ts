export interface CatalogEntry { pluginId: string; entryDigest: string | null }

export type CatalogRefresh<T> =
  | {status: 'ready'; catalog: T}
  | {status: 'reload'}
  | {status: 'failed'; failure: unknown}

/**
 * Refresh the application catalog for the mounted modules (`loaded`: plugin ID to entry digest).
 *
 * A transport failure (fetch rejects with a TypeError, such as Chromium's ERR_NETWORK_CHANGED or a reset
 * connection) is retried once with the same signal, so the retry shares the original refresh budget. A timeout
 * or abort is not retried: the budget is spent. Any HTTP response, a refused one included, is never retried.
 * If the catalog cannot be confirmed while a module is mounted, or no longer serves a mounted module at its
 * digest, the caller must reload.
 */
export async function refreshCatalog<T extends {applications: CatalogEntry[]}>(
  load: (signal: AbortSignal) => Promise<T>, signal: AbortSignal, loaded: ReadonlyMap<string, string>
): Promise<CatalogRefresh<T>> {
  let catalog: T
  try {
    try {
      catalog = await load(signal)
    } catch (failure) {
      if (signal.aborted || !(failure instanceof TypeError)) throw failure
      catalog = await load(signal)
    }
  } catch (failure) {
    return loaded.size ? {status: 'reload'} : {status: 'failed', failure}
  }
  if ([...loaded].some(([plugin, digest]) => !catalog.applications.some(app =>
    app.pluginId === plugin && app.entryDigest === digest))) return {status: 'reload'}
  return {status: 'ready', catalog}
}
