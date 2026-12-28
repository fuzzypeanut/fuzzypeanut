<script lang="ts">
  import Status from '../../design-system/src/Status.svelte'
  let {capabilities = []}: {capabilities?: string[]} = $props()
</script>

{#if capabilities.length}
  <Status>This plugin is the selected provider of {#each capabilities as capability, index (capability)}{index ? ', ' : ''}<code>{capability}</code>{/each}, in another release. With this release {capabilities.length > 1 ? 'these capabilities are' : 'the capability is'} unavailable until you test the release and select it under Capability providers. If a plugin requires it, that plugin must be disabled first.</Status>
{/if}

<style>
  code { overflow-wrap: anywhere; }
</style>
