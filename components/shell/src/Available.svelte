<script lang="ts">
  import {onMount} from 'svelte'
  import {dependencyError, settingsRefusals} from './dependency-error'
  import {administration, ApiError, type ApplicationActions, type AvailablePlugin, type AvailablePlugins,
    type InstallReview} from '../../sdk-typescript/src/index'
  import ProviderReview from './ProviderReview.svelte'
  import AccessReview from './AccessReview.svelte'
  import {applyAccessReview, permissionLabel, ReplacementRefused, replacements, setAsideConnections, type ReviewedPermission} from './permissions'
  import InterfaceChoice from './InterfaceChoice.svelte'
  import Reselection from './Reselection.svelte'
  import Button from '../../design-system/src/Button.svelte'
  import Dialog from '../../design-system/src/Dialog.svelte'
  import PageHeader from '../../design-system/src/PageHeader.svelte'
  import Status from '../../design-system/src/Status.svelte'
  import Table from '../../design-system/src/Table.svelte'

  let {organization, chooseProvider}: {organization: string; chooseProvider: () => void} = $props()
  let view = $state<AvailablePlugins>()
  let denied = $state(false)
  let error = $state('')
  let message = $state('')
  let open = $state(false)
  let busy = $state(false)
  let selected = $state<{plugin: AvailablePlugin; architecture: 'amd64' | 'arm64'; operation: 'install' | 'upgrade'}>()
  let review = $state<InstallReview>()
  let reviewError = $state('')
  let optional = $state<string[]>([])
  let frontend = $state(false)
  let values = $state<Record<string, string>>({})
  let actions = $state<ApplicationActions>()
  let restore = $state<boolean | null>(null)
  let replace = $state(true)
  let allowMembers = $state(false)
  let group = $state('')
  // Routes whose permission is optional (for example an application's administration) are never admitted with the
  // members' access: only to the group chosen for each one, or to no group.
  let optionalGroups = $state<Record<string, string>>({})
  // One request ID per confirmation: a retry after an unconfirmed answer repeats the same request.
  let confirmation = $state<{requestId: string; revision: number}>()
  const scope = new AbortController()

  const states: Record<string, string> = {
    queued: 'Waiting to download', fetching: 'Downloading', installing: 'Verifying and approving',
    pending: 'Waiting for deployment and readiness', submitted: 'Deployment submitted',
    running: 'Workload running, awaiting readiness verification', active: 'Installed', withdrawn: 'Withdrawn',
    refused: 'Refused',
  }
  const codes: Record<string, string> = {
    SOURCE_DISABLED: 'This source is disabled or was removed.',
    SOURCE_UNAVAILABLE: 'The source could not be reached. Try again later.',
    VERSION_UNKNOWN: 'The source no longer lists this version. Refresh the list.',
    VERSION_REVOKED: 'The source revoked this version.',
    WORKLOAD_POLICY: 'This version cannot run on this installation.',
    ...settingsRefusals,
    SIGNATURE_INVALID: 'The package signature does not match a trusted publisher key.',
    PUBLISHER_UNTRUSTED: 'No trusted publisher key covers this plugin. Trust its publisher under Publishers first.',
    ARTIFACT_MISMATCH: 'The downloaded package does not match its index entry.',
    GRANT_REQUIRED: 'Approve every required permission.',
    FRONTEND_UNAPPROVED: 'Allow the signed frontend to run.',
    PROVISIONING_UNAVAILABLE: 'This plugin needs a database, secrets or network access that this installation cannot provision yet.',
    INPUT_REQUIRED: 'Enter every requested secret.',
    EGRESS_BINDING_REQUIRED: 'A requested network profile has no operator profile of the same name.',
    INPUT_TOO_LARGE: 'The entered secrets are too large.',
    OPERATION_CONFLICT: 'Another change to this plugin is in progress.',
    STALE_GENERATION: 'The catalog changed meanwhile. Review the plugin again.',
    REVIEW_REQUIRED: 'Review the plugin again.',
  }
  const explain = (code?: string | null) => dependencyError(code) || (code && codes[code]) || (code ? `Refused (${code}).` : 'Refused.')
  const busyStates = new Set(['queued', 'fetching', 'installing', 'pending', 'submitted', 'running'])
  let progressing = $derived(!!view && (view.requests.some(request => busyStates.has(request.state))
    || view.sources.some(source => source.refresh && ['queued', 'refreshing'].includes(source.refresh.state))))
  let rows = $derived(view?.plugins ?? [])

  async function load() {
    try {
      const current = await administration.availablePlugins(organization, scope.signal)
      if (!scope.signal.aborted) { view = current; denied = false }
    } catch (failure) {
      if (scope.signal.aborted) return
      denied = failure instanceof ApiError && failure.status === 403
      if (!denied) error = 'Available plugins could not be loaded.'
    }
  }

  async function refresh() {
    if (!view) return
    try {
      await administration.refreshAvailablePlugins(organization, view.revision, crypto.randomUUID(), scope.signal)
    } catch (failure) {
      if (!scope.signal.aborted && !(failure instanceof ApiError && failure.status === 409)) {
        error = 'The sources could not be refreshed.'
      }
    }
    await load()
  }

  onMount(() => {
    let timer: ReturnType<typeof setTimeout>
    // Opening the view asks for a refresh; the Registry refreshes each source at most hourly.
    async function poll() {
      await load()
      if (!scope.signal.aborted) timer = setTimeout(poll, progressing ? 2000 : 15000)
    }
    void load().then(refresh).then(() => { if (!scope.signal.aborted) timer = setTimeout(poll, 2000) })
    return () => { scope.abort(); clearTimeout(timer) }
  })

  async function select(plugin: AvailablePlugin) {
    if (!view || !plugin.operation || !plugin.version || !plugin.architectures.length || busy) return
    selected = {plugin, operation: plugin.operation, architecture: plugin.architectures[0]}
    review = undefined
    reviewError = ''
    optional = []
    frontend = false
    values = {}
    restore = null
    replace = true
    allowMembers = false
    group = ''
    optionalGroups = {}
    confirmation = undefined
    open = true
    void administration.applicationActions(organization, scope.signal)
      .then(result => { actions = result; group = result.groups[0] ?? '' }).catch(() => { actions = undefined })
    await reviewSelected()
  }

  /** Asks for the review until the fetcher has downloaded and verified the signed manifest. */
  async function reviewSelected() {
    const current = selected
    review = undefined
    reviewError = ''
    while (current && selected === current && open && !scope.signal.aborted && view) {
      try {
        const result = await administration.reviewAvailablePlugin(organization, {source: current.plugin.source,
          pluginId: current.plugin.pluginId, version: current.plugin.version!, architecture: current.architecture},
          view.revision, crypto.randomUUID(), scope.signal)
        if (result.state === 'ready') { if (selected === current) review = result; return }
      } catch (failure) {
        if (scope.signal.aborted) return
        reviewError = failure instanceof ApiError ? explain(failure.code) : 'The review could not be loaded.'
        return
      }
      await new Promise(resolve => setTimeout(resolve, 1000))
    }
  }

  const isOptional = (action: string) => !!review?.permissions.some(item => item.id === action && item.optional)
  let memberRoutes = $derived(review?.routes.filter(route => !isOptional(route.action)) ?? [])
  let optionalRoutes = $derived(review?.routes.filter(route => isOptional(route.action) && optional.includes(route.action)) ?? [])
  let permissions = $derived<ReviewedPermission[]>((review?.permissions ?? []).map(permission => ({...permission,
    routes: review!.routes.filter(route => route.action === permission.id).map(route => route.routeId)})))
  let waiting = $derived((actions?.setAside ?? []).filter(item => item.pluginId === selected?.plugin.pluginId))
  let connections = $derived(selected ? setAsideConnections(actions, selected.plugin.pluginId) : 0)
  let blocked = $derived(!!review && review.provisioning.required && !review.provisioning.available)
  let administratorSecrets = $derived(review?.provisioning.available ? review.secrets.filter(item => !item.generated) : [])

  async function confirm() {
    if (!selected || !review || !view || busy || blocked) return
    confirmation ??= {requestId: crypto.randomUUID(), revision: view.revision}
    busy = true
    reviewError = ''
    const {plugin, architecture, operation} = selected
    const secrets: Record<string, 'generated' | 'administrator'> = {}
    for (const item of review.secrets) secrets[item.reference] = item.generated ? 'generated' : 'administrator'
    try {
      await administration.confirmAvailablePlugin(organization, operation, {source: plugin.source,
        pluginId: plugin.pluginId, version: plugin.version!, architecture, manifestDigest: review.manifestDigest,
        frontend, grants: [...review.permissions.filter(item => !item.optional).map(item => item.id), ...optional],
        ...(review.provisioning.available ? {egress: Object.fromEntries(review.egress.map(item => [item.profile, item.binding])),
          secrets, values} : {})}, confirmation.revision, confirmation.requestId, scope.signal)
      const changing = replace && replacements(permissions).length > 0
      if (actions && (changing || waiting.length || connections)) {
        try {
          await applyAccessReview(organization, plugin.pluginId, review.candidate, {replace: changing, restore}, scope.signal)
          actions = await administration.applicationActions(organization, scope.signal)
        } catch (failure) {
          message = `${plugin.name ?? plugin.pluginId} is being installed. ${failure instanceof ReplacementRefused
            ? 'The earlier access was given again, but the new permissions that replace it were not. Give them'
            : 'The earlier access could not be changed. Answer the question'} under Manage plugins once the plugin is active.`
        }
      }
      if (actions?.administratorApproved) {
        let revision = actions.revision
        const admit = async (routes: typeof memberRoutes, groupId: string | null) => {
          revision = (await administration.admitApplicationActions(organization, plugin.pluginId,
            routes.map(route => ({action: route.action, routeId: route.routeId})), groupId,
            revision, crypto.randomUUID(), scope.signal)).revision
        }
        if (allowMembers && memberRoutes.length) {
          try { await admit(memberRoutes, group || null) } catch {
            message = `${plugin.name ?? plugin.pluginId} is being installed, but members could not be allowed to open it. Use Application access.`
          }
        }
        for (const route of optionalRoutes) {
          try { await admit([route], optionalGroups[route.action] || null) } catch {
            message = `${plugin.name ?? plugin.pluginId} is being installed, but ${route.action} could not be admitted. Use Application access.`
          }
        }
      }
      if (scope.signal.aborted) return
      open = false
      selected = undefined
      await load()
    } catch (failure) {
      if (scope.signal.aborted) return
      if (failure instanceof ApiError && failure.status !== 503) {
        confirmation = undefined
        reviewError = explain(failure.code)
      } else reviewError = 'The installation could not be confirmed. Retry the same request.'
    } finally { busy = false }
  }
</script>

<PageHeader title="Available plugins" description="Plugins the enabled sources offer. Each one is verified against its source's signed index and a trusted publisher key before it is installed." />
{#if error}<Status kind="error">{error}</Status>{/if}
{#if message}<Status>{message}</Status>{/if}
<InterfaceChoice {organization} choose={chooseProvider}
  refresh={JSON.stringify([view?.requests.map(request => request.state), view?.plugins.map(plugin => plugin.installedVersion)])} />
{#if denied}
  <Status kind="error">Installing plugins requires the platform.plugins.install permission.</Status>
{:else if view}
  <section class="fp-panel">
    <h2>Plugins</h2>
    <div class="fp-actions"><Button onclick={refresh}>Check sources for updates</Button></div>
    {#each view.sources as source (source.name)}
      {#if source.refresh?.state === 'refused' || source.code}
        <Status kind="error">Source {source.name}: {explain(source.refresh?.code ?? source.code)}</Status>
      {/if}
    {/each}
    {#if rows.length}
      <Table caption="Available plugins" columns={['Plugin', 'Publisher', 'Version', 'Installed', 'Actions']} {rows}
        key={plugin => JSON.stringify([plugin.source, plugin.pluginId, plugin.operation, plugin.version])}>
        {#snippet row(plugin)}
          <th scope="row">{plugin.name ?? plugin.pluginId}<br><small><code>{plugin.pluginId}</code> · {plugin.source}</small></th>
          <td>{plugin.publisher}{#if !plugin.trusted}<br><small>Publisher not trusted</small>{/if}</td>
          <td>{plugin.version ?? 'None available'}</td>
          <td>{plugin.disabled ? 'Disabled' : plugin.installedVersion ?? '—'}{#if plugin.installedRevoked}<br><strong class="revoked">Revoked by its source</strong>{/if}</td>
          <td>
            {#if plugin.disabled}
              <small>Disabled. Re-enable it under Manage plugins; it keeps its data.</small>
            {:else if plugin.operation && plugin.trusted && plugin.architectures.length}
              <Button aria-label={`${plugin.operation === 'upgrade' ? 'Upgrade' : 'Install'} ${plugin.name ?? plugin.pluginId} ${plugin.version}`}
                disabled={busy} onclick={() => select(plugin)}>{plugin.operation === 'upgrade' ? 'Upgrade' : 'Install'}</Button>
            {/if}
          </td>
        {/snippet}
      </Table>
    {:else}
      <p>No plugins are available yet. Sources are checked when this page opens.</p>
    {/if}
  </section>
  {#if view.requests.length}
    <section class="fp-panel">
      <h2>Installation progress</h2>
      <Table caption="Installation progress" columns={['Plugin', 'Version', 'Status', 'Technical information']} rows={view.requests}>
        {#snippet row(request)}
          <th scope="row">{request.pluginId}</th><td>{request.version}</td>
          <td>{states[request.state] ?? request.state}{#if request.state === 'refused'}: {explain(request.code)}{/if}
            {#if request.state === 'fetching' && request.bytesTotal}<br><progress value={request.bytesDone ?? 0} max={request.bytesTotal}></progress>{/if}</td>
          <td><details><summary>Details</summary><p>Request <code>{request.requestId}</code></p>
            <p>{request.operation} from {request.source} for {request.architecture}</p></details></td>
        {/snippet}
      </Table>
    </section>
  {/if}
{/if}

<Dialog bind:open title={selected?.operation === 'upgrade' ? 'Review plugin upgrade' : 'Review plugin installation'}>
  {#if selected}
    <div class="fp-form">
      <p>{selected.operation === 'upgrade' ? 'Upgrade' : 'Install'} {selected.plugin.name ?? selected.plugin.pluginId} {selected.plugin.version}
        from {selected.plugin.source}?</p>
      {#if selected.plugin.architectures.length > 1}
        <label>Architecture
          <select bind:value={selected.architecture} disabled={busy || !!confirmation} onchange={reviewSelected}>
            {#each selected.plugin.architectures as architecture (architecture)}<option value={architecture}>{architecture}</option>{/each}
          </select>
        </label>
      {/if}
      <Reselection capabilities={selected.plugin.reselection} />
      {#if !review && !reviewError}<p role="status">Downloading and verifying the signed manifest…</p>{/if}
      {#if review}
        <p>Publisher <strong>{review.publisher}</strong>{#if selected.plugin.installedVersion} · Current release {selected.plugin.installedVersion}{/if}</p>
        {#if review.description}<p>{review.description}</p>{/if}
        <details>
          <summary>Technical information</summary>
          <p>Plugin <code>{review.pluginId}</code></p>
          <p>Candidate <code>{review.candidate}</code></p>
          <p>Manifest <code>{review.manifestDigest}</code></p>
          {#each review.services as service (service.id)}
            <p>Service <code>{service.id}</code>{service.database ? ' · own database' : ''}{service.audit ? ' · writes audit records' : ''}</p>
          {/each}
        </details>
        <ProviderReview providers={review.providers} />
        {#if review.permissions.length}
          <fieldset disabled={busy || !!confirmation}>
            <legend>Plugin permissions</legend>
            {#each review.permissions as permission (permission.id)}
              {#if permission.optional}
                <label class="consent"><input type="checkbox" value={permission.id} bind:group={optional}>
                  <span>{permissionLabel(permission)} <code>{permission.id}</code></span></label>
              {:else}
                <p>{permissionLabel(permission)} <code>{permission.id}</code> (required)</p>
              {/if}
            {/each}
          </fieldset>
        {/if}
        {#if review.egress.length}
          <fieldset><legend>Network access</legend>
            {#each review.egress as item (item.profile)}
              <p>Outbound profile <code>{item.profile}</code>, bound to the operator profile <code>{item.binding}</code></p>
            {/each}
          </fieldset>
        {/if}
        {#if review.secrets.length}
          <fieldset disabled={busy || !!confirmation}><legend>Secrets</legend>
            {#each review.secrets as item (item.reference)}
              {#if item.generated}
                <p><code>{item.reference}</code>: generated during installation</p>
              {:else if administratorSecrets.includes(item)}
                <label>{item.reference}<input type="password" autocomplete="off" bind:value={values[item.reference]}></label>
              {:else}
                <p><code>{item.reference}</code>: must be entered</p>
              {/if}
            {/each}
          </fieldset>
        {/if}
        {#if blocked}<Status kind="error">{codes.PROVISIONING_UNAVAILABLE}</Status>{/if}
        {#if review.frontend}
          <p>The frontend runs as trusted code on the workspace origin. It can act with the signed-in user's access within that origin. Publisher verification confirms who signed the package. The frontend runs without a sandbox, and code safety requires separate review.</p>
          <label class="consent"><input type="checkbox" bind:checked={frontend} disabled={busy || !!confirmation}>
            <span>Allow the signed frontend to run in the application Shell</span></label>
        {/if}
        <AccessReview plugin={review.pluginId} name={review.name ?? review.pluginId} {permissions} {waiting} {connections}
          disabled={busy || !!confirmation} bind:restore bind:replace />
        {#if actions?.administratorApproved && memberRoutes.length}
          <label class="consent"><input type="checkbox" bind:checked={allowMembers} disabled={busy || !!confirmation}>
            <span>Allow members to open {review.name ?? review.pluginId}</span></label>
          {#if allowMembers && actions.groups.length}
            <label>Group <select bind:value={group} disabled={busy || !!confirmation}>
              {#each actions.groups as id (id)}<option value={id}>{id}</option>{/each}
            </select></label>
          {/if}
        {/if}
        {#if actions?.administratorApproved}
          {#each optionalRoutes as route (route.routeId)}
            <label>Group allowed to use <code>{route.action}</code>
              <select bind:value={optionalGroups[route.action]} disabled={busy || !!confirmation}>
                <option value="">No group yet (grant it later in Application access)</option>
                {#each actions.groups as id (id)}<option value={id}>{id}</option>{/each}
              </select></label>
          {/each}
        {/if}
      {/if}
      {#if reviewError}<Status kind="error">{reviewError}</Status>{/if}
      <div class="fp-actions">
        <Button primary onclick={confirm} disabled={busy || !review || blocked || (review.frontend && !frontend)
          || ((waiting.length > 0 || connections > 0) && restore === null) || administratorSecrets.some(item => !values[item.reference])}>
          {selected.operation === 'upgrade' ? 'Confirm upgrade' : 'Confirm installation'}</Button>
      </div>
    </div>
  {/if}
</Dialog>

<style>
  .consent { display: flex; align-items: baseline; gap: 0.5rem; }
  .revoked { color: var(--fp-color-danger, inherit); }
  code { overflow-wrap: anywhere; }
</style>
