<script lang="ts">
  import type {shell} from '../../sdk-typescript/src/index'
  let {providers = []}: {providers?: shell.ProviderReview[]} = $props()
</script>

{#each providers as provider (provider.id)}
  <fieldset>
    <legend>Capability provider</legend>
    <p><code>{provider.capability}</code> · {provider.version}</p>
    {#if provider.implements}<p>Claims to implement <code>{provider.implements}</code></p>{/if}
    <p>Installing this package does not select it as the active provider.</p>
    <p>Declared support <code>{provider.supportedFeatures.join(', ') || 'None listed'}</code></p>
    <p>Unsupported features <code>{provider.unsupportedFeatures.join(', ') || 'None listed'}</code></p>
    <p>Available scopes {provider.scopes.join(', ')}</p>
    <p>Deployment targets {provider.deploymentTargets.map(target => target === 'helm' ? 'Helm' : 'Compose').join(', ')}</p>
    <p>Migration {provider.migration === 'stateful' ? 'includes stored data' : 'covers configuration only'}</p>
    <details>
      <summary>Provider contracts</summary>
      <p>Provider <code>{provider.id}</code> · Service <code>{provider.service}</code></p>
      <p>Contract range <code>{provider.contractRange}</code></p>
      <p>Permissions <code>{provider.permissions.join(', ') || 'None listed'}</code></p>
      <p>Configuration <code>{provider.configurationSchema.path}</code> · <code>{provider.configurationSchema.digest}</code></p>
      {#if provider.exportContract}
        <p>Export <code>{provider.exportContract.path}</code> · <code>{provider.exportContract.digest}</code></p>
      {/if}
      {#if provider.importContract}
        <p>Import <code>{provider.importContract.path}</code> · <code>{provider.importContract.digest}</code></p>
      {/if}
    </details>
  </fieldset>
{/each}

<style>
  code { overflow-wrap: anywhere; }
</style>
