<script lang="ts">
  import {onDestroy} from 'svelte'
  import {administration, ApiError, type RetainedUninstallCatalog} from '../../sdk-typescript/src/index'
  import DependentCheck from './DependentCheck.svelte'
  import {retryTransportOnce} from './catalog-refresh'
  import Button from '../../design-system/src/Button.svelte'
  import Dialog from '../../design-system/src/Dialog.svelte'
  import Status from '../../design-system/src/Status.svelte'
  import Table from '../../design-system/src/Table.svelte'

  let {organization, onuninstalled}: {organization:string; onuninstalled?: () => void} = $props()
  let catalog = $state<RetainedUninstallCatalog>()
  let loadFailed = $state(false)
  type Command = {pluginId:string; generation:number; requestId:string}
  type State = RetainedUninstallCatalog['plugins'][number]['state']
  let selected = $state('')
  let check = $state<'loading' | 'failed' | 'gone' | 'ready'>('loading')
  let pending = $state<Command & {dependents: {pluginId:string; name?:string; state?:State}[]}>()
  let checks = 0
  let open = $state(false)
  let busy = $state(false)
  let error = $state('')
  let message = $state('')
  const scope = new AbortController()
  onDestroy(() => scope.abort())

  const read = (org: string) => retryTransportOnce(signal => administration.retainedUninstallCatalog(org,signal), scope.signal)

  async function load(org: string) {
    loadFailed = false
    try {
      const result = await read(org)
      if (!scope.signal.aborted) catalog = result
    } catch (failure) {
      if (scope.signal.aborted) return
      catalog = undefined
      loadFailed = !(failure instanceof ApiError && failure.status===403)
    }
  }

  $effect(() => { void load(organization) })

  /** Opens the dialog with the current dependents: another administrator may have changed them since the page loaded. */
  async function prepare(pluginId: string) {
    if (busy) return
    const turn = ++checks
    selected = pluginId
    pending = undefined
    check = 'loading'
    error = ''
    message = ''
    open = true
    let current: RetainedUninstallCatalog
    try {
      current = await read(organization)
    } catch {
      if (!scope.signal.aborted && turn === checks) check = 'failed'
      return
    }
    if (scope.signal.aborted || turn !== checks) return
    catalog = current
    const plugin = current.plugins.find(item => item.pluginId === pluginId)
    if (plugin?.state !== 'disabled') {
      check = 'gone'
      return
    }
    const states = new Map(current.plugins.map(item => [item.pluginId, item.state]))
    pending = {pluginId,generation:current.generation,requestId:crypto.randomUUID(),
      dependents:(plugin.dependents ?? []).map(item => ({...item, state:states.get(item.pluginId)}))}
    check = 'ready'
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
      if (result.state==='uninstalled') onuninstalled?.()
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
  <Table caption="Disabled and uninstalled plugins" columns={['Plugin','Status','Actions']} rows={catalog.plugins}
    key={plugin => plugin.pluginId}>
    {#snippet row(plugin)}
      <th scope="row">{plugin.pluginId}</th>
      <td>{plugin.state==='disabled' ? 'Disabled' : plugin.state==='cleanupPending' ? 'Cleanup pending' : 'Uninstalled, data retained'}</td>
      <td>
        {#if plugin.state==='disabled'}
          <Button disabled={busy} aria-label={`Uninstall ${plugin.pluginId}`} onclick={() => prepare(plugin.pluginId)}>Uninstall</Button>
        {:else if plugin.request}
          {@const command = {...plugin.request,pluginId:plugin.pluginId}}
          <Button aria-disabled={busy} aria-label={`Check uninstall for ${plugin.pluginId}`} onclick={() => uninstall(command)}>Check cleanup</Button>
        {/if}
      </td>
    {/snippet}
  </Table>
{/if}

<Dialog bind:open title="Uninstall plugin and keep its data">
  <DependentCheck name={selected} {check} count={pending?.dependents.length ?? 0}
    gone={`${selected} is no longer waiting to be uninstalled.`} retry={() => void prepare(selected)} />
  {#if pending}
    {@const command = pending}
    {#if command.dependents.length}
      <p>These plugins require {command.pluginId}. It can be uninstalled when they are uninstalled.</p>
      <ul aria-label="Plugins to uninstall first">
        {#each command.dependents as item (item.pluginId)}
          <li>{item.name ? item.name + " " : ""}<code>{item.pluginId}</code>: {item.state === 'cleanupPending'
            ? 'cleanup pending, use Check cleanup' : item.state === 'disabled' ? 'disabled' : 'still enabled'}</li>
        {/each}
      </ul>
    {:else}
      <p>Uninstall {command.pluginId} for this organization? Its data will be retained. The access that people have to it and its connections to other applications end now. They are set aside and can return when it is installed again.</p>
      {#if error}<Status kind="error">{error}</Status>{/if}
      <Button primary disabled={busy} onclick={() => uninstall(command)}>Confirm uninstall</Button>
    {/if}
  {/if}
</Dialog>

<style>
  code { overflow-wrap: anywhere; }
</style>
