// Signed synthetic frontend used only by the live controller fixture.
export async function mount(container, context) {
  const status = document.createElement('p')
  status.textContent = 'Connecting to the deployed calendar…'
  container.append(status)
  const response = await fetch(context.route, {
    headers: {'X-FP-Organization':context.organization},
    credentials:'same-origin', redirect:'error', signal:context.signal
  })
  if (!response.ok || !response.body) throw new Error('Deployed calendar unavailable')
  const stream = response.body.getReader()
  const {value} = await stream.read()
  if (!new TextDecoder().decode(value).startsWith('data: deployed')) {
    await stream.cancel()
    throw new Error('Unexpected deployed calendar response')
  }
  status.textContent = 'Calendar reached the controller-deployed workload.'
  return {unmount() { status.remove(); void stream.cancel().catch(() => {}) }}
}
