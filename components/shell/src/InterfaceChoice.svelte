<script lang="ts">
  import {administration, type shell} from '../../sdk-typescript/src/index'
  import Button from '../../design-system/src/Button.svelte'
  import Status from '../../design-system/src/Status.svelte'
  import {interfaceLabel} from './labels'

  // Leads to the choice of the application that serves an interface: for one application in its settings, and without PLUGIN
  // for every interface that waits for a choice. REFRESH: the state of the page, whose change asks again.
  let {organization, plugin, refresh, choose}: {organization: string; plugin?: string; refresh?: string; choose: () => void} = $props()
  let capabilities = $state.raw<shell.CapabilityProviderAdministration['capabilities']>([])

  $effect(() => {
    void refresh
    const controller = new AbortController()
    // Without the permission to choose there is nothing to lead to.
    administration.capabilityProviders(organization, controller.signal)
      .then(current => { capabilities = current.capabilities.filter(item => item.interface) })
      .catch(() => { if (!controller.signal.aborted) capabilities = [] })
    return () => controller.abort()
  })

  const shown = $derived(capabilities.filter(item => plugin ? item.providers.some(provider => provider.pluginId === plugin)
    : !item.selected && item.providers.length))
</script>

{#each shown as item (item.capability)}
  {@const label = interfaceLabel(item.capability)}
  {@const active = item.providers.find(provider => provider.active)}
  <Status kind="info">
    {#if active}{label} is provided by {active.name}.
    {:else if item.selected}{label} is not available to members, although {item.selectedName ?? item.selected} is selected.
    {:else}{label} is not available to members yet. Choose the application that provides it: {item.providers.map(provider => provider.name).join(', ')}.{/if}
  </Status>
  <div class="fp-actions"><Button onclick={choose}>{active ? 'Change' : 'Choose'} who provides {label.toLowerCase()}</Button></div>
{/each}
