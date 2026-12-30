<script lang="ts">
  import {onMount} from 'svelte'
  import {dependencyError} from './dependency-error'
  import {administration, ApiError, type ApplicationActions, type InstallablePackage, type PluginInstallationCatalog,
    type PluginReleaseOperation} from '../../sdk-typescript/src/index'
  import ProviderReview from './ProviderReview.svelte'
  import AccessReview from './AccessReview.svelte'
  import Reselection from './Reselection.svelte'
  import {applyAccessReview, permissionLabel, replacements, type ReviewedPermission} from './permissions'
  import Button from '../../design-system/src/Button.svelte'
  import Dialog from '../../design-system/src/Dialog.svelte'
  import Status from '../../design-system/src/Status.svelte'
  import Table from '../../design-system/src/Table.svelte'

  let {organization,oninstalled}: {organization:string; oninstalled?:()=>void} = $props()
  const operations = ['install','upgrade','rollback','enable'] as const
  const labels = {install:'Install',upgrade:'Upgrade',rollback:'Roll back',enable:'Re-enable'}
  const confirmations = {install:'Confirm installation',upgrade:'Confirm upgrade',rollback:'Confirm rollback',enable:'Confirm re-enablement'}
  const states = {pending:'Waiting for deployment and readiness',submitted:'Deployment submitted',
    running:'Workload running, awaiting readiness verification',active:'Active',withdrawn:'Withdrawn'}
  let catalogs = $state<Partial<Record<PluginReleaseOperation,PluginInstallationCatalog>>>({})
  let packages = $derived(operations.flatMap(operation => (catalogs[operation]?.packages ?? []).map(pkg => ({pkg,operation}))))
  let installations = $derived(operations.flatMap(operation => catalogs[operation]?.installations ?? []))
  let pending = $state<{pkg:InstallablePackage; operation:PluginReleaseOperation; requestId:string; generation:number}>()
  let optional = $state<string[]>([])
  let frontend = $state(false)
  let inputs = $state(false)
  let actions = $state<ApplicationActions>()
  let restore = $state<boolean | null>(null)
  let replace = $state(true)
  let open = $state(false)
  let busy = $state(false)
  let error = $state('')
  let confirmation = $state<Parameters<typeof administration.installPlugin>[1]>()
  const scope = new AbortController()

  async function load() {
    // All lists are shown at once: a row that arrives later would move the others under the pointer.
    const next = {...catalogs}
    let failed = false
    await Promise.all(operations.map(async operation => {
      try {
        next[operation] = await administration.pluginInstallations(organization,scope.signal,operation)
      } catch (failure) {
        if (failure instanceof ApiError && failure.status===403) delete next[operation]
        else failed = true
      }
    }))
    if (scope.signal.aborted) return
    catalogs = next
    try {
      const current = await administration.applicationActions(organization,scope.signal)
      if (!open) actions = current
    } catch { /* Only those who may install plugins answer for earlier access. */ }
    if (failed && !busy) error = 'Plugin lifecycle status could not be loaded.'
  }

  onMount(() => {
    let timer: ReturnType<typeof setTimeout>
    async function refresh() {
      await load()
      if (!scope.signal.aborted) timer = setTimeout(refresh,5000)
    }
    void refresh()
    return () => { scope.abort(); clearTimeout(timer) }
  })

  function select(pkg: InstallablePackage, operation: PluginReleaseOperation) {
    const catalog = catalogs[operation]
    if (!catalog || busy) return
    pending = {pkg,operation,requestId:crypto.randomUUID(),generation:catalog.generation}
    confirmation = undefined
    optional = []
    frontend = false
    inputs = false
    restore = null
    replace = true
    error = ''
    open = true
  }

  // A plugin whose earlier access still waits for an answer although it is installed again, for example by the operator.
  const unanswered = $derived([...new Set((actions?.setAside ?? []).map(item => item.pluginId))].filter(plugin =>
    installations.some(item => item.pluginId === plugin && item.state === 'active')))
  let answered = $state<{plugin: string; candidate: string; name: string; permissions: ReviewedPermission[]}>()
  let answering = $state(false)

  async function answer(plugin: string) {
    error = ''
    try {
      const installed = (await administration.accessPermissions(organization,scope.signal)).plugins
        .find(item => item.pluginId === plugin)
      if (!installed || scope.signal.aborted) return
      answered = {plugin,candidate:installed.candidate,name:installed.name,permissions:installed.permissions}
      restore = null
      replace = true
      answering = true
    } catch (failure) {
      if (scope.signal.aborted) return
      error = failure instanceof ApiError && failure.status===403
        ? 'Answering for earlier access also requires the permission to manage application access.'
        : 'The permissions of the plugin could not be loaded.'
    }
  }

  async function saveAnswer() {
    if (!answered || restore === null || busy) return
    busy = true
    error = ''
    try {
      await applyAccessReview(organization,answered.plugin,answered.candidate,{replace:replace && replacements(answered.permissions).length > 0,restore},scope.signal)
      answering = false
      answered = undefined
      await load()
    } catch (failure) {
      if (scope.signal.aborted) return
      if (failure instanceof ApiError && failure.status === 409) {
        // The answer was for the release that the question showed.
        answering = false
        answered = undefined
        await load()
        error = 'The release or the access changed meanwhile, so the answer was not saved. Check the current state.'
      } else error = 'The answer could not be saved. Try again.'
    } finally { busy = false }
  }

  async function confirm() {
    if (!pending || busy) return
    const {pkg,operation,requestId,generation} = pending
    confirmation ??= {candidate:pkg.candidate,architecture:pkg.architecture,frontend,
      grants:[...(pkg.permissions ?? []).filter(item=>!item.optional).map(item=>item.id),...optional],
      ...(pkg.newInputs?.length ? {approvedInputs:pkg.newInputs.map(item=>`${item.kind}:${item.name}`)} : {})}
    busy = true
    error = ''
    try {
      await administration.installPlugin(organization,confirmation,generation,requestId,scope.signal,operation)
      let unsaved = false
      const permissions = pkg.permissions ?? []
      const changing = (operation === 'install' || operation === 'upgrade') && replace && replacements(permissions).length > 0
      if (changing || (operation === 'install' && restore !== null)) {
        try {
          await applyAccessReview(organization,pkg.pluginId,pkg.candidate,
            {replace:changing,restore:operation === 'install' ? restore : null},scope.signal)
        } catch { unsaved = true }
      }
      if (scope.signal.aborted) return
      open = false
      pending = undefined
      oninstalled?.()
      await load()
      if (unsaved) error = `${pkg.name} is being installed, but the earlier access could not be changed. Use Application access.`
    } catch (failure) {
      if (scope.signal.aborted) return
      if (failure instanceof ApiError && [400,401,403,409,428].includes(failure.status)) {
        open = false
        pending = undefined
        error = dependencyError(failure.code) ?? 'The release change was rejected. Review the available packages.'
        await load()
      } else error = 'The release change could not be confirmed. Retry the same request.'
    } finally { busy = false }
  }
</script>

{#if error && !open && !answering}<Status kind="error">{error}</Status>{/if}
{#each unanswered as plugin (plugin)}
  {@const name = installations.find(item => item.pluginId === plugin)?.name ?? plugin}
  <Status kind="info">{name} is installed again. The access that people had before is still set aside.</Status>
  <div class="fp-actions"><Button disabled={busy} onclick={() => answer(plugin)}>Decide on earlier access to {name}</Button></div>
{/each}
{#if packages.length}
  <Table caption="Available plugin releases" columns={['Plugin','Publisher','Release','Actions']} rows={packages}
    key={({pkg,operation}) => JSON.stringify([operation,pkg.pluginId,pkg.candidate,pkg.architecture])}>
    {#snippet row(option)}
      {@const {pkg,operation} = option}
      <th scope="row">{pkg.name}</th><td>{pkg.publisher}</td><td>{pkg.version}</td>
      <td><Button aria-label={`${labels[operation]} ${pkg.name} ${pkg.version}`} disabled={busy}
        onclick={() => select(pkg,operation)}>{labels[operation]}</Button></td>
    {/snippet}
  </Table>
{/if}
{#if installations.length}
  <Table caption="Release activity" columns={['Plugin','Action','Status','Technical information']} rows={installations}>
    {#snippet row(item)}
      <th scope="row">{item.name}</th><td>{labels[item.operation]}</td>
      <td>{states[item.state]}</td>
      <td><details><summary>Details</summary><p>Request <code>{item.requestId}</code></p></details></td>
    {/snippet}
  </Table>
{/if}

<Dialog bind:open title={pending?.operation==='install' ? 'Review plugin installation' : 'Review plugin release change'}>
  {#if pending}
    <div class="fp-form">
    <p>{labels[pending.operation]} {pending.pkg.name} {pending.pkg.version}?</p>
    <p>Publisher <strong>{pending.pkg.publisher}</strong>{pending.pkg.activeVersion ? ` · Current release ${pending.pkg.activeVersion}` : ''}</p>
    {#if pending.operation !== 'install'}
      <p>The plugin keeps its data, and the network access and secrets approved for its earlier release{pending.pkg.newInputs?.length ? ' that this release still uses' : ''}.</p>
    {/if}
    {#if pending.pkg.newInputs?.length}
      <fieldset disabled={busy || !!confirmation}>
        <legend>New in this release</legend>
        <p>An update brought this release while the plugin was disabled. It also asks for:</p>
        {#each pending.pkg.newInputs as item (`${item.kind}:${item.name}`)}
          {#if item.kind === 'egress'}
            <p>Network access: outbound profile <code>{item.name}</code>, bound to the operator profile <code>{item.binding}</code></p>
          {:else}
            <p>Secret <code>{item.name}</code>: {item.binding === 'generated' ? 'generated during deployment' : item.binding === 'operator' ? 'supplied by the operator' : 'entered by an administrator'}</p>
          {/if}
        {/each}
        <label class="consent"><input type="checkbox" bind:checked={inputs}>
          <span>Allow this network access and these secrets</span>
        </label>
      </fieldset>
    {/if}
    <Reselection capabilities={pending.pkg.reselection} />
    <details>
      <summary>Technical information</summary>
      <p>Plugin <code>{pending.pkg.pluginId}</code></p>
      <p>Architecture <code>{pending.pkg.architecture}</code></p>
      <p>Candidate <code>{pending.pkg.candidate}</code></p>
    </details>
    <ProviderReview providers={pending.pkg.providers} />
    {#if pending.pkg.permissions?.length}
      <fieldset disabled={busy || !!confirmation}>
        <legend>Plugin permissions</legend>
        {#each pending.pkg.permissions as permission (permission.id)}
          {#if permission.optional}
            <label class="consent"><input type="checkbox" value={permission.id} bind:group={optional}>
              <span>{permissionLabel(permission)} <code>{permission.id}</code></span>
            </label>
          {:else}
            <p>{permissionLabel(permission)} <code>{permission.id}</code> (required)</p>
          {/if}
        {/each}
      </fieldset>
    {/if}
    {#if pending.operation === 'install' || pending.operation === 'upgrade'}
      <AccessReview plugin={pending.pkg.pluginId} name={pending.pkg.name} permissions={pending.pkg.permissions ?? []}
        waiting={pending.operation === 'install' ? actions?.setAside : []} disabled={busy || !!confirmation} bind:restore bind:replace />
    {/if}
    {#if pending.pkg.audit}
      <p>Writes to the organization audit log.</p>
    {/if}
    {#if pending.pkg.frontend}
      <p>The frontend runs as trusted code on the workspace origin. It can act with the signed-in user's access within that origin. Publisher verification confirms who signed the package. The frontend runs without a sandbox, and code safety requires separate review.</p>
      <label class="consent"><input type="checkbox" bind:checked={frontend} disabled={busy || !!confirmation}>
        <span>Allow the signed frontend to run in the application Shell</span>
      </label>
    {/if}
    {#if error}<Status kind="error">{error}</Status>{/if}
    <div class="fp-actions">
      <Button primary onclick={confirm} disabled={busy || (pending.operation === 'install' && restore === null
        && !!actions?.setAside.some(item => item.pluginId === pending?.pkg.pluginId)) || (pending.pkg.frontend && !frontend) || (!!pending.pkg.newInputs?.length && !inputs)}>{confirmations[pending.operation]}</Button>
    </div>
    </div>
  {/if}
</Dialog>

<Dialog bind:open={answering} title="Earlier access">
  {#if answered}
    <div class="fp-form">
      <AccessReview plugin={answered.plugin} name={answered.name} permissions={answered.permissions}
        waiting={actions?.setAside} disabled={busy} bind:restore bind:replace />
      {#if error}<Status kind="error">{error}</Status>{/if}
      <div class="fp-actions"><Button primary onclick={saveAnswer} disabled={busy || restore === null}>Save</Button></div>
    </div>
  {/if}
</Dialog>

<style>
  .consent { display: flex; align-items: baseline; gap: 0.5rem; }
  code { overflow-wrap: anywhere; }
</style>
