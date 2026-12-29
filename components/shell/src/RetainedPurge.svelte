<script lang="ts">
  import {onDestroy} from 'svelte'
  import {administration,ApiError,type RetainedPurgeCatalog,type RetainedPurgePlan,type RetainedPurgeScope} from '../../sdk-typescript/src/index'
  import Button from '../../design-system/src/Button.svelte'
  import Dialog from '../../design-system/src/Dialog.svelte'
  import Status from '../../design-system/src/Status.svelte'
  import Table from '../../design-system/src/Table.svelte'

  let {organization}: {organization:string} = $props()
  let catalog = $state<RetainedPurgeCatalog>()
  let prepared = $state<RetainedPurgePlan>()
  let open = $state(false)
  let busy = $state(false)
  let consent = $state(false)
  let error = $state('')
  const lifetime = new AbortController()
  onDestroy(() => lifetime.abort())

  async function load() {
    try {
      catalog = await administration.retainedPurgeCatalog(organization,lifetime.signal)
    } catch (failure) {
      if (lifetime.signal.aborted) return
      catalog = undefined
      if (!(failure instanceof ApiError && [403,404].includes(failure.status))) {
        error = 'Retained data status could not be loaded.'
      }
    }
  }

  $effect(() => { void load() })
  $effect(() => { if (!open) { prepared = undefined; consent = false } })

  async function prepare(item:RetainedPurgeScope) {
    if (busy || !catalog) return
    busy = true
    error = ''
    try {
      prepared = await administration.prepareRetainedPurge(
        organization,item,catalog.generation,crypto.randomUUID(),lifetime.signal)
      open = true
    } catch {
      if (!lifetime.signal.aborted) error = 'Purge could not be prepared. Refresh the retained data status.'
    } finally { busy = false }
  }

  async function confirm() {
    if (!prepared || !consent || busy) return
    busy = true
    error = ''
    try {
      await administration.confirmRetainedPurge(organization,prepared,lifetime.signal)
      open = false
      await load()
    } catch {
      if (lifetime.signal.aborted) return
      open = false
      await load()
      error = 'The confirmation could not be verified. Check the current purge status before preparing another request.'
    } finally { busy = false }
  }
</script>

{#if error}<Status kind="error">{error}</Status>{/if}
{#if catalog}
  <section aria-label="Retained plugin data">
    <div class="fp-actions"><Button disabled={busy} onclick={load}>Refresh retained data status</Button></div>
    {#if catalog.scopes.length}
      <Table caption="Retained plugin data eligible for purge" columns={['Plugin','Data scope','Actions']} rows={catalog.scopes}
        key={item => JSON.stringify([item.plugin,item.uninstall,item.scope])}>
        {#snippet row(item)}
          <th scope="row">{item.plugin}</th>
          <td>{item.scope}</td>
          <td><Button disabled={busy} onclick={() => prepare(item)}>Review purge</Button></td>
        {/snippet}
      </Table>
    {/if}
    {#if catalog.requests.length}
      <Table caption="Retained data purge requests" columns={['Plugin','Data scope','Status']} rows={catalog.requests}>
        {#snippet row(item)}
          <th scope="row">{item.plugin}</th>
          <td>{item.scope}</td>
          <td>{item.state==='purged' ? 'Data owner verified deletion' : 'Confirmed, awaiting signed data owner receipt'}</td>
        {/snippet}
      </Table>
    {/if}
  </section>
{/if}

<Dialog bind:open title="Purge retained plugin data">
  {#if prepared}
    <div class="fp-form">
      <p>Permanently delete active data for {prepared.plan.plugin} in organization {prepared.plan.organization}, scope {prepared.plan.scope}.</p>
      <p>The independent data owner must also authorize deletion. This workflow does not delete backups and archives.</p>
      <label><input type="checkbox" bind:checked={consent} /> I confirm deletion of the displayed retained data scope.</label>
      <div class="fp-actions">
        <Button disabled={busy} onclick={() => {open = false}}>Cancel</Button>
        <Button primary disabled={busy || !consent} onclick={confirm}>Confirm permanent deletion</Button>
      </div>
    </div>
  {/if}
</Dialog>
