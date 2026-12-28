<script lang="ts">
  import {onDestroy} from 'svelte'
  import {administration, ApiError, type RetainedUninstallCatalog} from '../../sdk-typescript/src/index'
  import {retryTransportOnce} from './catalog-refresh'
  import Button from '../../design-system/src/Button.svelte'
  import Dialog from '../../design-system/src/Dialog.svelte'
  import Status from '../../design-system/src/Status.svelte'
  import Table from '../../design-system/src/Table.svelte'

  let {organization}: {organization:string} = $props()
  let catalog = $state<RetainedUninstallCatalog>()
  let loadFailed = $state(false)
  type Command = {pluginId:string; generation:number; requestId:string}
  let pending = $state<Command & {dependents: NonNullable<RetainedUninstallCatalog['plugins'][number]['dependents']>}>()
  let open = $state(false)
  let busy = $state(false)
  let error = $state('')
  let message = $state('')
  const scope = new AbortController()
  onDestroy(() => scope.abort())

  async function load(org: string) {
    loadFailed = false
    try {
      const result = await retryTransportOnce(signal => administration.retainedUninstallCatalog(org,signal), scope.signal)
      if (!scope.signal.aborted) catalog = result
    } catch (failure) {
      if (scope.signal.aborted) return
      catalog = undefined
      loadFailed = !(failure instanceof ApiError && failure.status===403)
    }
  }

  $effect(() => { void load(organization) })

  function prepare({pluginId, dependents = []}: RetainedUninstallCatalog['plugins'][number]) {
    if (!catalog || busy) return
    pending = {pluginId,generation:catalog.generation,requestId:crypto.randomUUID(),dependents}
    error = ''
    message = ''
    open = true
  }

  async function uninstall(command: Command) {
    if (busy) return
    busy = true
    error = ''
    message = ''
    try {
      const result = await administration.uninstallPluginRetainingData(organization,
        command.pluginId,command.generation,command.requestId,scope.signal)
      if (scope.signal.aborted) return
      open = false
      pending = undefined
      message = result.state==='uninstalled'
        ? `Uninstalled ${command.pluginId}. Its data was retained.`
        : 'Uninstall requested. Workload cleanup is pending.'
      await load(organization)
    } catch (failure) {
      if (scope.signal.aborted) return
      if (failure instanceof ApiError && [400,401,403,409,428].includes(failure.status)) {
        open = false
        pending = undefined
        error = failure.code === 'DEPENDENCY_IN_USE'
          ? 'Another installed plugin requires this plugin. Uninstall the dependent plugin first.'
          : 'Uninstall was rejected. Review the current plugin status.'
        await load(organization)
      } else {
        error = 'Uninstall could not be confirmed. Retry to check the same request.'
      }
    } finally { busy = false }
  }
</script>

{#if error && !open}<Status kind="error">{error}</Status>{/if}
{#if message}<Status kind="success">{message}</Status>{/if}
{#if loadFailed}
  <Status kind="error">Disabled plugins could not be loaded.</Status>
  <Button disabled={busy} onclick={() => load(organization)}>Reload disabled plugins</Button>
{:else if catalog?.plugins.length}
  <Table caption="Disabled and uninstalled plugins" columns={['Plugin','Status','Actions']} rows={catalog.plugins}>
    {#snippet row(plugin)}
      <th scope="row">{plugin.pluginId}</th>
      <td>{plugin.state==='disabled' ? 'Disabled' : plugin.state==='cleanupPending' ? 'Cleanup pending' : 'Uninstalled, data retained'}</td>
      <td>
        {#if plugin.state==='disabled'}
          <Button disabled={busy} aria-label={`Uninstall ${plugin.pluginId}`} onclick={() => prepare(plugin)}>Uninstall</Button>
        {:else if plugin.request}
          {@const command = {...plugin.request,pluginId:plugin.pluginId}}
          <Button aria-disabled={busy} aria-label={`Check uninstall for ${plugin.pluginId}`} onclick={() => uninstall(command)}>Check cleanup</Button>
        {/if}
      </td>
    {/snippet}
  </Table>
{/if}

<Dialog bind:open title="Uninstall plugin and keep its data">
  {#if pending}
    {@const command = pending}
    {#if command.dependents.length}
      <p>These plugins require {command.pluginId}. Uninstall them first.</p>
      <ul aria-label="Plugins to uninstall first">
        {#each command.dependents as item (item.pluginId)}
          <li>{item.name ? item.name + " " : ""}<code>{item.pluginId}</code></li>
        {/each}
      </ul>
    {:else}
      <p>Uninstall {command.pluginId} for this organization? Its data will be retained.</p>
      {#if error}<Status kind="error">{error}</Status>{/if}
      <Button primary disabled={busy} onclick={() => uninstall(command)}>Confirm uninstall</Button>
    {/if}
  {/if}
</Dialog>
