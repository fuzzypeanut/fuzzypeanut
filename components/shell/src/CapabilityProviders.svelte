<script lang="ts">
  import {administration, ApiError, type CapabilityProviderCommand, type shell} from '../../sdk-typescript/src/index'
  import Button from '../../design-system/src/Button.svelte'
  import Dialog from '../../design-system/src/Dialog.svelte'
  import PageHeader from '../../design-system/src/PageHeader.svelte'
  import Status from '../../design-system/src/Status.svelte'
  import Table from '../../design-system/src/Table.svelte'
  import {interfaceLabel} from './labels'

  type Capability = shell.CapabilityProviderAdministration['capabilities'][number]
  type Pending = {command: CapabilityProviderCommand; revision: number; requestId: string
    capability: Capability; provider?: shell.CapabilityProvider}

  let {organization}: {organization: string} = $props()
  let catalog = $state<shell.CapabilityProviderAdministration>()
  let error = $state('')
  let message = $state('')
  let busy = $state(false)
  let opened = $state(false)
  // A retry after an unconfirmed answer repeats the same request.
  let pending = $state<Pending>()
  let scope: AbortController

  const codes: Record<string, string> = {
    STALE_GENERATION: 'The providers changed meanwhile. Review the current state and try again.',
    PROVIDER_UNAVAILABLE: 'This provider release is no longer active.',
    PROVIDER_UNCHANGED: 'This provider release is already selected.',
    PROVIDER_IN_USE: 'A plugin requires this capability from its current provider. Disable that plugin, change the provider, then enable the plugin again.',
    CONSUMER_INCOMPATIBLE: 'At least one plugin does not accept the version this provider offers.',
    SCOPE_UNSUPPORTED: 'This provider cannot be selected for a single organization.',
    STATEFUL_MIGRATION_REQUIRED: 'The current or the new provider holds data, or does not say whether it does. This page moves no data. If the selected provider now runs a release that holds data, roll it back to the selected release, or uninstall it and purge its data. Then change the provider.',
    TEST_REQUIRED: 'Test the connection to this provider first. A test counts for one hour.',
  }
  const wayOut = 'Disable that plugin, use the default provider, then review and enable the plugin again.'
  const resets: Record<string, string> = {
    CONSUMER_INCOMPATIBLE: `At least one plugin does not accept the version that the plugin owning this capability now offers. ${wayOut}`,
    STATEFUL_MIGRATION_REQUIRED: `The selected provider or the plugin owning this capability holds data, or does not say whether it does. If it is the owning plugin: ${wayOut} If it is the selected provider: roll it back to the selected release, or uninstall it and purge its data. Then use the default provider.`,
  }
  const failures: Record<string, string> = {
    ROUTE_UNAVAILABLE: 'The platform has no active route to it',
    WORKLOAD_UNAVAILABLE: 'It did not answer or could not prove its identity',
  }
  const states: Record<shell.CapabilityConsumer['status'], string> = {
    available: 'Available', unavailable: 'Unavailable: no active provider', incompatible: 'Unavailable: incompatible version',
    ambiguous: 'Unavailable: several providers match', inactive: 'Plugin not active',
  }
  const operations = {test: 'Tested', select: 'Selected', reset: 'Reset to default'}
  // An interface of the platform has no package that owns it, so without a choice nobody provides it.
  const named = (capability: Capability) => capability.interface ? interfaceLabel(capability.capability) : capability.capability

  async function load(org: string, signal: AbortSignal) {
    try {
      const current = await administration.capabilityProviders(org, signal)
      if (!signal.aborted) catalog = current
    } catch (failure) {
      if (signal.aborted) return
      catalog = undefined
      error = failure instanceof ApiError && failure.status === 403
        ? 'You do not have permission to manage capability providers. An operator grants it separately.'
        : 'The capability providers could not be loaded.'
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

  async function send(change: Pending, done: () => string) {
    if (busy) return
    const org = organization
    const signal = scope.signal
    busy = true
    error = ''
    message = ''
    try {
      await administration.changeCapabilityProvider(org, change.command, change.revision, change.requestId, signal)
      if (signal.aborted) return
      pending = undefined
      opened = false
      await load(org, signal)
      if (!signal.aborted && catalog) message = done()
    } catch (failure) {
      if (signal.aborted) return
      if (failure instanceof ApiError && [400, 401, 403, 409].includes(failure.status)) {
        pending = undefined
        opened = false
        await load(org, signal)
        error = (failure.code && (change.command.operation === 'reset' && resets[failure.code] || codes[failure.code])) || (failure.status === 403
          ? 'You do not have permission to manage capability providers.' : 'The change was refused. Review the current state.')
      } else {
        error = 'The change could not be confirmed. Try again to check the same request.'
      }
    } finally { if (!signal.aborted) busy = false }
  }

  function test(capability: Capability, provider: shell.CapabilityProvider) {
    if (!catalog) return
    const command = {operation: 'test', capability: capability.capability, pluginId: provider.pluginId,
      candidate: provider.candidate} as const
    const retry = pending?.command.operation === 'test' && JSON.stringify(pending.command) === JSON.stringify(command)
    if (!retry) pending = {command, revision: catalog.revision, requestId: crypto.randomUUID(), capability, provider}
    void send(pending!, () => {
      const result = catalog?.capabilities.find(item => item.capability === capability.capability)?.providers
        .find(item => item.pluginId === provider.pluginId)?.test
      return result?.code ? `The connection test of ${provider.name} failed.` : `The connection test of ${provider.name} passed.`
    })
  }

  function review(capability: Capability, provider?: shell.CapabilityProvider) {
    if (!catalog || busy) return
    pending = {capability, provider, revision: catalog.revision, requestId: crypto.randomUUID(), command: provider
      ? {operation: 'select', capability: capability.capability, pluginId: provider.pluginId, candidate: provider.candidate}
      : {operation: 'reset', capability: capability.capability}}
    error = ''
    message = ''
    opened = true
  }

  function confirm() {
    const change = pending
    if (change) void send(change, () => change.capability.interface
      ? `${named(change.capability)} is ${change.provider ? `now provided by ${change.provider.name}` : 'no longer available to members'}.`
      : change.provider ? `${change.provider.name} now provides ${change.capability.capability}.`
      : `${change.capability.capability} uses its default provider again.`)
  }
</script>

{#snippet served(capability: Capability)}
  {@const label = named(capability)}
  {@const active = capability.providers.find(provider => provider.active)}
  {#if active}
    <p>{label} is provided by <strong>{active.name}</strong>. An administrator tested and selected version {capability.testedVersion}.
      {#if active.packageVersion !== capability.testedVersion}It runs version {active.packageVersion} now, and the selection followed that change.{/if}</p>
  {:else if capability.selected}
    <p><strong>{capability.selectedName ?? capability.selected}</strong> is selected, but {capability.selectedServing
      ? 'its running release does not offer this, or only in another major version' : 'it is not active'}. {label} is not available to members. No other application takes its place by itself.</p>
  {:else}
    <p>{label} is not available to members, because no application is selected. Test the connection to one below, then use it.</p>
  {/if}
{/snippet}

{#snippet limits(provider: shell.CapabilityProvider)}
  {#if provider.declaration}
    <p>Unsupported features <code>{provider.declaration.unsupportedFeatures.join(', ') || 'None listed'}</code></p>
    <p>Supported features <code>{provider.declaration.supportedFeatures.join(', ') || 'None listed'}</code></p>
    <p>Scopes {provider.declaration.scopes.join(', ')}</p>
    <p>{provider.declaration.migration === 'stateful' ? 'Holds data' : 'Holds configuration only'}</p>
  {:else}<p>{provider.native ? 'No limits declared' : 'Keeps its data for itself'}</p>{/if}
{/snippet}

<PageHeader title="Capability providers" description="Which installed plugin serves each shared capability in this organization." />
{#if error && !opened}<Status kind="error">{error}</Status>{/if}
{#if message}<Status kind="success">{message}</Status>{/if}
{#if catalog}
  {#each catalog.capabilities as capability (capability.capability)}
    <section class="fp-panel" aria-label={named(capability)}>
      <h2>{#if capability.interface}{named(capability)}{:else}<code>{capability.capability}</code>{/if}</h2>
      {#if capability.interface}{@render served(capability)}{:else}<p>{capability.selected ? 'An administrator selected the provider.' : 'The plugin that owns this capability provides it.'}
        {#if capability.selected && !capability.providers.some(provider => provider.active)}
          {#if capability.providers.some(provider => provider.pluginId === capability.selected)}
            The selected provider <code>{capability.selected}</code> now runs another release, so the capability is unavailable. Test the connection to this release and select it, or use another provider.
          {:else}The selected provider <code>{capability.selected}</code> is not active, so the capability is unavailable.{/if}{/if}</p>{/if}
      {#if capability.devicesUnserved}
        <Status>Connected devices, such as phones, cannot sync through this provider. The platform knows no application that owns this capability. If an application owns it, devices are served once its package has been fetched from a source. Devices cannot use a capability that another kind of plugin owns.</Status>
      {/if}
      <Table caption={`Providers of ${named(capability)}`} columns={['Provider', 'Limits', 'Connection test', 'Actions']}
        rows={capability.providers} key={provider => JSON.stringify([provider.pluginId, provider.candidate, provider.version])}>
        {#snippet row(provider)}
          <th scope="row">{provider.name} {provider.packageVersion}{provider.active ? ' (in use)' : ''}<br>
            <code>{provider.pluginId}</code><br>Capability version {provider.version}</th>
          <td>{@render limits(provider)}</td>
          <td>{#if !provider.test}Not tested{:else}{provider.test.code ? `Failed. ${failures[provider.test.code]}` : 'Passed'}<br>
            {new Date(provider.test.testedAt).toLocaleString()}{provider.test.current ? '' : ' (out of date)'}{/if}</td>
          <td class="fp-actions">
            <Button disabled={busy} aria-label={`Test connection to ${provider.name}`}
              onclick={() => test(capability, provider)}>Test connection</Button>
            {#if !provider.active}
              <Button disabled={busy || !provider.test?.current || !!provider.test.code} aria-label={`Use ${provider.name}`}
                onclick={() => review(capability, provider)}>Use this provider</Button>
            {/if}
            {#if provider.configurable}<p class="fp-hint">An administrator changes its settings under Server settings or Organization settings.</p>{/if}
          </td>
        {/snippet}
      </Table>
      {#if capability.consumers.length}
        <Table caption={`Plugins using ${named(capability)}`} columns={['Plugin', 'Accepted versions', 'State']}
          rows={capability.consumers}>
          {#snippet row(consumer)}
            <th scope="row">{consumer.name}<br><code>{consumer.pluginId}</code></th>
            <td><code>{consumer.range}</code>{consumer.required ? ', required' : ', optional'}</td>
            <td>{states[consumer.status]}</td>
          {/snippet}
        </Table>
      {:else}<Status kind="empty">No approved plugin uses this capability.</Status>{/if}
      {#if capability.selected}
        <Button disabled={busy} onclick={() => review(capability)}>{capability.interface ? `Turn off ${named(capability).toLowerCase()}` : 'Use the default provider'}</Button>
      {/if}
    </section>
  {:else}<Status kind="empty">No installed plugin declares a capability provider.</Status>{/each}
  {#if catalog.history.length}
    <section class="fp-panel">
      <h2>Recent changes</h2>
      <Table caption="Recent provider changes" columns={['Change', 'Capability', 'Provider', 'Administrator', 'Time']} rows={catalog.history}>
        {#snippet row(change)}
          <th scope="row">{change.operation === 'reset' && change.capability.startsWith('fp.') ? 'Turned off' : operations[change.operation]}{change.operation === 'test' ? (change.code ? ', failed' : ', passed') : ''}</th>
          <td><code>{change.capability}</code></td>
          <td>{#if change.pluginId}<code>{change.pluginId}</code>{/if}
            {#if change.operation !== 'test' && change.previous && change.previous !== change.pluginId}<br>Replaced <code>{change.previous}</code>{/if}</td>
          <td><code>{change.actorId}</code></td>
          <td>{new Date(change.occurredAt).toLocaleString()}</td>
        {/snippet}
      </Table>
    </section>
  {/if}
{:else if !error}
  <Status kind={organization ? 'loading' : 'empty'}>{organization ? 'Loading capability providers…' : 'Select an organization.'}</Status>
{/if}

<Dialog bind:open={opened} title={pending?.capability.interface ? `${pending.provider ? 'Choose who provides' : 'Turn off'} ${named(pending.capability).toLowerCase()}`
  : pending?.provider ? 'Replace provider' : 'Use the default provider'}>
  {#if pending}
    <div class="fp-form">
      {#if pending.capability.interface}
        {@const label = named(pending.capability)}
        {#if pending.provider}
          <p>{label} will be provided by <strong>{pending.provider.name} {pending.provider.packageVersion}</strong>. What members hand
            to it goes to this application, and later updates of it keep the selection.</p>
        {:else}<p>{label} will no longer be available to members.</p>{/if}
        <p>The change applies to this organization at once. Data and settings stay with each application. The selection gives
          nobody a new permission: members also need access to the application.</p>
      {:else}
      <p>{#if pending.provider}Use <strong>{pending.provider.name} {pending.provider.packageVersion}</strong> for{:else}Return to the default provider of{/if}
        <code>{pending.capability.capability}</code>?</p>
      {#if pending.provider}{@render limits(pending.provider)}{/if}
      <p>The change applies to this organization at once. Data and settings are not copied. Members also need access to
        the new provider's plugin.</p>
      {/if}
      {#if pending.capability.consumers.length}
        <p>Affected plugins: {pending.capability.consumers.map(consumer => consumer.name).join(', ')}</p>
      {/if}
      {#if error}<Status kind="error">{error}</Status>{/if}
      <div class="fp-actions"><Button primary disabled={busy} onclick={confirm}>Confirm provider change</Button></div>
    </div>
  {/if}
</Dialog>

<style>
  code { overflow-wrap: anywhere; }
  td p { margin: 0 0 .25rem; }
</style>
