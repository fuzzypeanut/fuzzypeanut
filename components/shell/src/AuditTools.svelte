<script lang="ts">
  import {onDestroy} from 'svelte'
  import {ApiError, exportAudit, type AuditFilter} from '../../sdk-typescript/src/index'
  import Button from '../../design-system/src/Button.svelte'
  import Status from '../../design-system/src/Status.svelte'
  import Toolbar from '../../design-system/src/Toolbar.svelte'

  let {organization, filter, onapply}: {organization: string; filter: AuditFilter; onapply: (filter: AuditFilter) => void} = $props()

  const identifier = '[A-Za-z0-9._:\\-]{1,128}'
  function local(iso?: string) {
    if (!iso) return ''
    const time = new Date(iso)
    const pad = (value: number) => String(value).padStart(2, '0')
    return `${time.getFullYear()}-${pad(time.getMonth() + 1)}-${pad(time.getDate())}T${pad(time.getHours())}:${pad(time.getMinutes())}`
  }
  // The form starts from the applied filter; later prop changes come from this form.
  // svelte-ignore state_referenced_locally
  const initial = filter
  let actorId = $state(initial.actorId ?? '')
  let action = $state(initial.action ?? '')
  let since = $state(local(initial.since))
  let until = $state(local(initial.until))
  let error = $state('')
  let busy = $state(false)
  let part = $state(0)
  let resume = $state<number | null>(null)
  const scope = new AbortController()
  onDestroy(() => scope.abort())

  function apply(event: SubmitEvent) {
    event.preventDefault()
    error = ''
    // Times are entered in local minutes; the upper bound includes the whole selected minute.
    const from = since ? new Date(since).toISOString() : undefined
    const to = until ? new Date(new Date(until).getTime() + 59_999).toISOString() : undefined
    if (from && to && from > to) { error = 'The start time must not be later than the end time.'; return }
    resume = null
    part = 0
    onapply({actorId: actorId.trim() || undefined, action: action.trim() || undefined, since: from, until: to})
  }

  function clear() {
    actorId = action = since = until = ''
    error = ''
    resume = null
    part = 0
    onapply({})
  }

  async function download() {
    if (busy) return
    busy = true
    error = ''
    try {
      const result = await exportAudit(organization, filter, resume ?? 0, scope.signal)
      if (scope.signal.aborted) return
      part += 1
      const link = document.createElement('a')
      link.href = URL.createObjectURL(result.blob)
      link.download = `audit-${organization}-${part}.jsonl`
      link.click()
      setTimeout(() => URL.revokeObjectURL(link.href), 0)
      resume = result.nextSequence
    } catch (failure) {
      if (scope.signal.aborted) return
      error = failure instanceof ApiError && failure.status === 400 ? 'Check the filter values and try again.'
        : failure instanceof ApiError && failure.status === 403 ? 'You do not have permission to export these records.'
        : failure instanceof ApiError && failure.code === 'EXPORT_LIMIT' ? 'Another export is still running. Wait until it has finished, then try again.'
        : 'The export could not be completed.'
    } finally { busy = false }
  }
</script>

<section class="fp-panel" aria-label="Audit filters">
  <form class="fp-form" onsubmit={apply}>
    <label>Actor ID <input bind:value={actorId} maxlength="128" pattern={identifier}></label>
    <label>Action <input bind:value={action} maxlength="128" pattern={identifier}></label>
    <label>From <input type="datetime-local" bind:value={since}></label>
    <label>To <input type="datetime-local" bind:value={until}></label>
    <Toolbar label="Audit filter actions">
      <Button type="submit" primary>Apply filters</Button>
      <Button onclick={clear}>Clear filters</Button>
    </Toolbar>
  </form>
  {#if error}<Status kind="error">{error}</Status>{/if}
  <Toolbar label="Audit export">
    <Button onclick={download} disabled={busy}>{resume === null ? 'Export records' : 'Continue export'}</Button>
  </Toolbar>
  {#if resume !== null}
    <Status kind="info">Part {part} reached the export limit of 10,000 records or 8 MiB. Continue to download the next part.</Status>
  {:else if part}
    <Status kind="success">Export complete.</Status>
  {/if}
</section>
