// Browser qualification only. Classify known requests without collecting
// URLs, headers, bodies, exception messages or the contents of the page.
const routes = new Map([
  ['/api/v1/admin/plugins', {GET: 'catalog', PUT: 'disable'}],
  ['/api/v1/admin/plugins/uninstall', {GET: 'retained-catalog', PUT: 'uninstall'}],
  ['/api/v1/admin/plugins/available', {GET: 'available', PUT: 'available-action'}],
])

export function watchLifecycle(context, admin) {
  const pending = new WeakMap()
  const history = []
  const start = performance.now()
  const elapsed = () => Math.round(performance.now() - start)
  context.on('request', request => {
    const url = new URL(request.url())
    const method = request.method()
    if (url.origin !== admin || (method !== 'GET' && method !== 'PUT')) return
    const operation = routes.get(url.pathname)?.[method]
    if (!operation) return
    const event = {method, operation, startMs: elapsed(), outcome: 'pending'}
    pending.set(request, event)
    // Preserve the initial disable and uninstall even after long cleanup polling.
    if (history.length === 32) history.splice(8, 1)
    history.push(event)
  })
  context.on('response', response => {
    const event = pending.get(response.request())
    if (event) event.status = response.status()
  })
  function finish(request, failed) {
    const event = pending.get(request)
    if (!event) return
    event.elapsedMs = elapsed() - event.startMs
    if (failed) {
      const changed = request.failure()?.errorText === 'net::ERR_NETWORK_CHANGED'
      event.outcome = event.method === 'GET' ? 'lost-read' : 'unconfirmed-write'
      if (changed) event.transport = 'network-changed'
    } else {
      event.outcome = event.status >= 500 ? 'service-error' : event.status >= 400 ? 'refused'
        : event.status === 202 ? 'accepted' : 'complete'
    }
    pending.delete(request)
  }
  context.on('requestfinished', request => finish(request, false))
  context.on('requestfailed', request => finish(request, true))
  return () => history.map(event => ({...event, elapsedMs: event.elapsedMs ?? elapsed() - event.startMs}))
}

// The same transport result can leave different controls on screen. Only
// emit known state names, even if the page has unrelated alerts or is gone.
export async function lifecycleState(page) {
  if (!page || page.isClosed()) return 'page-unavailable'
  try {
    for (const [message, state] of [
      ['Uninstall could not be confirmed. Retry to check the same request.', 'uninstall-unconfirmed'],
      ['Uninstall was rejected. Review the current plugin status.', 'uninstall-rejected'],
      ['Disablement could not be confirmed. Retrying checks the same request.', 'disable-unconfirmed'],
      ['Disablement was rejected. Review the current plugin approvals.', 'disable-rejected'],
      ['Disabled plugins could not be loaded.', 'catalog-unavailable'],
      ['Uninstall requested. Workload cleanup is pending.', 'cleanup-pending'],
    ]) {
      if (await page.getByText(message, {exact: true}).first().isVisible()) return state
    }
    return 'other'
  } catch {
    return 'page-unavailable'
  }
}
