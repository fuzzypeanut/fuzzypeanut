<script lang="ts">
  import {onDestroy} from 'svelte'
  import {administration,ApiError,type PluginAdministrationCatalog} from '../../sdk-typescript/src/index'
  import Button from '../../design-system/src/Button.svelte'
  import Dialog from '../../design-system/src/Dialog.svelte'
  import PageHeader from '../../design-system/src/PageHeader.svelte'
  import Status from '../../design-system/src/Status.svelte'
  import Table from '../../design-system/src/Table.svelte'
  import RetainedPurge from './RetainedPurge.svelte'
  import RetainedUninstall from './RetainedUninstall.svelte'
  import DependentCheck from './DependentCheck.svelte'
  import PackageAdmission from './PackageAdmission.svelte'
  import InterfaceChoice from './InterfaceChoice.svelte'
  import PluginInstallations from './PluginInstallations.svelte'

  let {organization,admissionAvailable,uninstallAvailable,chooseProvider}:
    {organization:string;admissionAvailable?:boolean;uninstallAvailable?:boolean;chooseProvider:()=>void} = $props()
  let revision = $state(0)
  let admissionRevision = $state(0)
  let catalog = $state<PluginAdministrationCatalog>()
  let selected = $state({pluginId:'',name:''})
  let check = $state<'loading' | 'failed' | 'gone' | 'ready'>('loading')
  let pending = $state<{
    pluginId:string;name:string;generation:number;requestId:string
    dependents: {id:string; name?:string}[]
    disabled: {pluginId:string; name?:string}[]
  }>()
  let checks = 0
  let open = $state(false)
  let busy = $state(false)
  let error = $state('')
  let message = $state('')
  const scope = new AbortController()
  onDestroy(() => scope.abort())

  async function load(org: string) {
    try {
      const result = await administration.pluginCatalog(org,scope.signal)
      if (!scope.signal.aborted) catalog = result
    } catch (failure) {
      if (scope.signal.aborted) return
      catalog = undefined
      error = failure instanceof ApiError && failure.status === 403
        ? 'You do not have permission to manage plugins in this organization.'
        : 'The plugin catalog could not be loaded.'
    }
  }

  $effect(() => { if (organization) void load(organization) })

  /** Opens the dialog with the current dependents: another administrator may have changed them since the page loaded. */
  async function prepare(pluginId: string, name: string) {
    if (busy) return
    const turn = ++checks
    selected = {pluginId,name}
    pending = undefined
    check = 'loading'
    error = ''
    message = ''
    open = true
    let current: PluginAdministrationCatalog
    try {
      current = await administration.pluginCatalog(organization,scope.signal)
    } catch {
      if (!scope.signal.aborted && turn === checks) check = 'failed'
      return
    }
    if (scope.signal.aborted || turn !== checks) return
    catalog = current
    const plugin = current.plugins.find(item => item.pluginId === pluginId)
    if (!plugin) {
      check = 'gone'
      return
    }
    const names = new Map(current.plugins.map(item => [item.pluginId, item.name]))
    pending = {pluginId,name,generation:current.generation,requestId:crypto.randomUUID(),
      dependents:(plugin.requiredBy ?? []).map(id => ({id, name:names.get(id)})),disabled:plugin.disabledDependents ?? []}
    check = 'ready'
  }

  async function disable() {
    if (!pending || busy) return
    busy = true
    try {
      await administration.disablePlugin(organization,pending.pluginId,pending.generation,pending.requestId,scope.signal)
      if (scope.signal.aborted) return
      message = `Disabled ${pending.name}.`
      error = ''
      open = false
      pending = undefined
      revision += 1
      await load(organization)
    } catch (failure) {
      if (scope.signal.aborted) return
      if (failure instanceof ApiError && [400,401,403,409].includes(failure.status)) {
        open = false
        pending = undefined
        error = 'Disablement was rejected. Review the current plugin approvals.'
        await load(organization)
      } else {
        error = 'Disablement could not be confirmed. Retrying checks the same request.'
      }
    } finally { busy = false }
  }
</script>

<PageHeader title="Manage plugins" />
{#if admissionAvailable && organization}
  <PackageAdmission {organization} onadmitted={() => admissionRevision++} />
  {#key admissionRevision}<PluginInstallations {organization} oninstalled={() => void load(organization)} />{/key}
{/if}
{#if error && !open}<Status kind="error">{error}</Status>{/if}
{#if message}<Status kind="success">{message}</Status>{/if}
{#if organization}<InterfaceChoice {organization} choose={chooseProvider} refresh={JSON.stringify(catalog?.plugins.map(plugin => plugin.candidate))} />{/if}
{#if catalog?.plugins.length}
  <Table caption="Approved plugins" columns={['Plugin','Publisher','Technical information','Actions']} rows={catalog.plugins}
    key={plugin => JSON.stringify([plugin.pluginId,plugin.architecture])}>
    {#snippet row(plugin)}
      <th scope="row">{plugin.name ?? plugin.pluginId}</th><td>{plugin.publisher ?? '—'}</td>
      <td><details><summary>Details</summary>
        <p>Plugin <code>{plugin.pluginId}</code></p><p>Architecture <code>{plugin.architecture}</code></p>
        <p>Candidate <code>{plugin.candidate}</code></p>
      </details></td>
      <td><Button disabled={busy} aria-label={`Disable ${plugin.name ?? plugin.pluginId}`} onclick={() => prepare(plugin.pluginId,plugin.name ?? plugin.pluginId)}>Disable</Button></td>
    {/snippet}
  </Table>
{:else if catalog}
  <Status kind="empty">This organization has no approved plugins.</Status>
{:else if !error}
  <Status kind={organization ? 'loading' : 'empty'}>{organization ? 'Loading approved plugins…' : 'Select an organization.'}</Status>
{/if}

<Dialog bind:open title="Disable plugin">
  <DependentCheck name={selected.name} {check} count={pending ? pending.dependents.length + pending.disabled.length : 0}
    gone={`${selected.name} is no longer enabled.`} retry={() => void prepare(selected.pluginId,selected.name)} />
  {#if pending}
    <div class="fp-form">
      <p>Disable {pending.name} for this organization? Disablement retains its data.</p>
      {#if pending.dependents.length}
        <p>These plugins require {pending.name} and will also be unavailable while it is disabled.</p>
        <ul aria-label="Affected plugins">
          {#each pending.dependents as item (item.id)}
            <li>{item.name ? item.name + " " : ""}<code>{item.id}</code></li>
          {/each}
        </ul>
      {/if}
      {#if pending.disabled.length}
        <p>These disabled plugins also require {pending.name}. They must be uninstalled before {pending.name} can be uninstalled.</p>
        <ul aria-label="Disabled dependent plugins">
          {#each pending.disabled as item (item.pluginId)}
            <li>{item.name ? item.name + " " : ""}<code>{item.pluginId}</code></li>
          {/each}
        </ul>
      {/if}
      {#if error}<Status kind="error">{error}</Status>{/if}
      <div class="fp-actions"><Button primary disabled={busy} onclick={disable}>Confirm plugin disablement</Button></div>
    </div>
  {/if}
</Dialog>

{#if uninstallAvailable && organization}
  {#key revision}<RetainedUninstall {organization} onuninstalled={() => void load(organization)} />{/key}
{/if}

{#if organization}
  {#key organization}<RetainedPurge {organization} />{/key}
{/if}

<style>
  code { overflow-wrap: anywhere; }
</style>
