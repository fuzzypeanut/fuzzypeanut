// Fixture plugin frontend (PRD 0031 IN-8): shows what the running workload reports about its delivered inputs.
export async function mount(container, context) {
  const status = document.createElement('p')
  status.textContent = 'Reading the ledger workload…'
  container.append(status)
  const response = await fetch(`${context.route}/status`, {
    headers: {'X-FP-Organization': context.organization},
    credentials: 'same-origin', redirect: 'error', signal: context.signal,
  })
  if (!response.ok) throw new Error(`Ledger workload unavailable: ${response.status}`)
  const report = await response.json()
  status.textContent = report.database.error
    ? `Ledger database error: ${report.database.error}`
    : `Ledger database role ${report.database.role}, migration ${report.database.migration}; ` +
      `administrator secret SHA-256 ${report.adminTokenSha256}`
  return {unmount() { status.remove() }}
}
