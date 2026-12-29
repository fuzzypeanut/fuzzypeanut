<script lang="ts">
  import {administration, ApiError, type ConfiguredSource, type NewSource, type SourceAdministration} from '../../sdk-typescript/src/index'
  import Button from '../../design-system/src/Button.svelte'
  import Dialog from '../../design-system/src/Dialog.svelte'
  import PageHeader from '../../design-system/src/PageHeader.svelte'
  import Status from '../../design-system/src/Status.svelte'
  import Table from '../../design-system/src/Table.svelte'

  let {organization}: {organization: string} = $props()
  let catalog = $state<SourceAdministration>()
  let denied = $state(false)
  let error = $state('')
  let message = $state('')
  let busy = $state(false)
  let name = $state('')
  let url = $state('')
  let fingerprint = $state('')
  let privateNetwork = $state(false)
  let opened = $state(false)
  // One pending command per change: a retry after an unconfirmed answer repeats the same request.
  let pending = $state<{kind: 'add' | 'enable' | 'disable' | 'remove'; source: ConfiguredSource | NewSource; revision: number;
    requestId: string}>()
  let scope: AbortController

  const codes: Record<string, string> = {
    INVALID_SOURCE: 'Enter an HTTPS address ending in a slash, or file:///sources/NAME/ for a local directory.',
    SOURCE_CONFLICT: 'A source with this name or address exists, or its key changed. Review the current sources.',
    SOURCE_UNKNOWN: 'This source no longer exists.',
    SOURCE_BUSY: 'A download from this source is in progress. Remove it when the download ends.',
    STALE_GENERATION: 'The sources changed meanwhile. Review the current list and try again.',
    SOURCE_DISABLED: 'Enable the source before refreshing it.',
  }
  const refreshStates: Record<string, string> = {queued: 'Refresh requested', refreshing: 'Refreshing', done: 'Refreshed',
    refused: 'Last refresh refused'}

  /** Asks the fetcher to refresh one source's index. It changes no configuration, so it needs no confirmation. */
  async function refresh(source: ConfiguredSource) {
    if (!catalog || busy) return
    const org = organization
    const signal = scope.signal
    busy = true
    error = ''
    message = ''
    try {
      const result = await administration.refreshSource(org, source.name, source.fingerprint, catalog.revision,
        crypto.randomUUID(), signal)
      if (signal.aborted) return
      message = result.queued ? `A refresh of ${source.name} was requested. The list updates when it completes.`
        : `A refresh of ${source.name} was requested recently. A source is refreshed at most once an hour.`
      await load(org, signal)
      busy = false
      // The fetcher completes the refresh shortly; show its outcome without another click.
      for (let attempt = 0; attempt < 30 && !signal.aborted
        && catalog?.sources.some(item => item.name === source.name && ['queued', 'refreshing'].includes(item.refresh?.state ?? '')); attempt++) {
        await new Promise(resolve => setTimeout(resolve, 1000))
        await load(org, signal)
      }
    } catch (failure) {
      if (signal.aborted) return
      error = failure instanceof ApiError && failure.code && codes[failure.code] ? codes[failure.code]
        : 'The refresh could not be requested.'
    } finally { if (!signal.aborted) busy = false }
  }

  async function load(org: string, signal: AbortSignal) {
    try {
      const current = await administration.sources(org, signal)
      if (!signal.aborted) { catalog = current; denied = false }
    } catch (failure) {
      if (signal.aborted) return
      catalog = undefined
      denied = failure instanceof ApiError && failure.status === 403
      error = denied ? 'You do not have permission to manage sources. An operator grants it separately.'
        : 'The configured sources could not be loaded.'
    }
  }

  $effect(() => {
    const org = organization
    const controller = new AbortController()
    scope = controller
    error = ''
    if (org) void load(org, controller.signal)
    return () => controller.abort()
  })

  function prepareAdd(event: SubmitEvent) {
    event.preventDefault()
    if (!catalog || busy) return
    const source: NewSource = {name: name.trim(), url: url.trim(), fingerprint: fingerprint.trim().toLowerCase(), privateNetwork}
    const same = pending?.kind === 'add' && JSON.stringify(pending.source) === JSON.stringify(source)
    if (!same) pending = {kind: 'add', source, revision: catalog.revision, requestId: crypto.randomUUID()}
    error = ''
    message = ''
    opened = true
  }

  function prepare(kind: 'enable' | 'disable' | 'remove', source: ConfiguredSource) {
    if (!catalog || busy) return
    pending = {kind, source, revision: catalog.revision, requestId: crypto.randomUUID()}
    error = ''
    message = ''
    opened = true
  }

  async function confirm() {
    if (!pending || busy) return
    const org = organization
    const signal = scope.signal
    const {kind, source, revision, requestId} = pending
    busy = true
    try {
      if (kind === 'add') await administration.addSource(org, source as NewSource, revision, requestId, signal)
      else if (kind === 'remove') await administration.removeSource(org, source.name, source.fingerprint, revision, requestId, signal)
      else await administration.setSourceEnabled(org, source.name, source.fingerprint, kind === 'enable', revision, requestId, signal)
      if (signal.aborted) return
      message = {add: `Added source ${source.name}.`, enable: `Enabled source ${source.name}.`,
        disable: `Disabled source ${source.name}.`, remove: `Removed source ${source.name}.`}[kind]
      if (kind === 'add') { name = ''; url = ''; fingerprint = ''; privateNetwork = false }
      pending = undefined
      opened = false
      await load(org, signal)
      document.getElementById('sources-heading')?.focus()
    } catch (failure) {
      if (signal.aborted) return
      if (failure instanceof ApiError && [400, 401, 403, 409].includes(failure.status)) {
        pending = undefined
        error = (failure.code && codes[failure.code]) || (failure.status === 403
          ? 'You do not have permission to manage sources.' : 'The change was refused. Review the current sources.')
        await load(org, signal)
      } else {
        error = 'The change could not be confirmed. Confirming again checks the same request.'
      }
    } finally { if (!signal.aborted) busy = false }
  }
</script>

<PageHeader title="Sources" description="Places this installation can install plugins from. A source lists plugins; it never makes a publisher trusted." />
{#if error && !opened}<Status kind="error">{error}</Status>{/if}
{#if message}<Status kind="success">{message}</Status>{/if}
{#if catalog}
  <section class="fp-panel">
    <h2 id="sources-heading" tabindex="-1">Configured sources</h2>
    {#if catalog.sources.length}
      <Table caption="Configured sources" columns={['Source', 'Index key fingerprint', 'State', 'Actions']} rows={catalog.sources}
        key={source => source.name}>
        {#snippet row(source)}
          <th scope="row">{source.name}<br><code>{source.url}</code></th>
          <td><code class="fingerprint">{source.fingerprint}</code></td>
          <td>{source.enabled ? 'Enabled' : 'Disabled'}{source.privateNetwork ? ', private network' : ''}
            {#if source.serial != null}<br>Index serial {source.serial}{source.expired ? ' (expired)' : ''}{:else}<br>Not yet refreshed{/if}
            {#if source.refresh}<br>{refreshStates[source.refresh.state] ?? source.refresh.state}{#if source.refresh.code} (<code>{source.refresh.code}</code>){/if}{/if}</td>
          <td class="fp-actions">
            {#if source.enabled}
              <Button disabled={busy} aria-label={`Refresh source ${source.name}`} onclick={() => refresh(source)}>Refresh</Button>
              <Button disabled={busy} aria-label={`Disable source ${source.name}`} onclick={() => prepare('disable', source)}>Disable</Button>
            {:else}
              <Button disabled={busy} aria-label={`Enable source ${source.name}`} onclick={() => prepare('enable', source)}>Enable</Button>
            {/if}
            <Button variant="destructive" disabled={busy || source.busy} aria-label={`Remove source ${source.name}`}
              onclick={() => prepare('remove', source)}>Remove</Button>
          </td>
        {/snippet}
      </Table>
    {:else}<Status kind="empty">No sources are configured.</Status>{/if}
  </section>
  <section class="fp-panel">
    <h2>Add a source</h2>
    <p class="fp-hint">Get the address and the index key fingerprint from the source's publisher through a channel you
      trust. Plugins from a source still install only when their publisher is trusted.</p>
    <form class="fp-form" onsubmit={prepareAdd}>
      <label>Source name
        <input bind:value={name} required maxlength="63" pattern={'[a-z][a-z0-9]*(-[a-z0-9]+)*'} autocomplete="off">
      </label>
      <label>Source address
        <input bind:value={url} required maxlength="256" inputmode="url" autocomplete="off"
          placeholder="https://apps.example.org/stable/">
      </label>
      <label>Index key fingerprint (SHA-256)
        <input bind:value={fingerprint} required minlength="64" maxlength="64" pattern={'[0-9a-fA-F]{64}'}
          autocomplete="off" spellcheck="false">
      </label>
      <label class="fp-check"><input type="checkbox" bind:checked={privateNetwork}>
        The source is on this installation's private network</label>
      <Button type="submit" primary disabled={busy}>Review source</Button>
    </form>
  </section>
{:else if !error}
  <Status kind={organization ? 'loading' : 'empty'}>{organization ? 'Loading sources…' : 'Select an organization.'}</Status>
{/if}

<Dialog bind:open={opened} title={pending?.kind === 'add' ? 'Add source' : pending?.kind === 'remove' ? 'Remove source'
  : pending?.kind === 'enable' ? 'Enable source' : 'Disable source'}>
  {#if pending}
    <div class="fp-form">
      <p>{pending.kind === 'add' ? 'Add' : pending.kind === 'remove' ? 'Remove' : pending.kind === 'enable' ? 'Enable' : 'Disable'}
        source <strong>{pending.source.name}</strong> at <code>{pending.source.url}</code>?</p>
      <p>Index key fingerprint<br><code class="fingerprint">{pending.source.fingerprint}</code></p>
      {#if pending.kind === 'add'}
        <p class="fp-hint">Compare every character with the fingerprint the publisher gave you. This change applies to
          the whole installation and is recorded in the audit log.</p>
      {/if}
      {#if error}<Status kind="error">{error}</Status>{/if}
      <div class="fp-actions"><Button primary disabled={busy} onclick={confirm}>Confirm source change</Button></div>
    </div>
  {/if}
</Dialog>

<style>
  code { overflow-wrap: anywhere; }
  .fingerprint { font-family: monospace; word-break: break-all; }
  .fp-check { display: flex; gap: .5rem; align-items: center; }
</style>
