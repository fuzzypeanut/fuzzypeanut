<script lang="ts">
  import type { Snippet } from 'svelte'
  let {label, children, trigger, iconOnly = false}: {label: string; children: Snippet; trigger?: Snippet; iconOnly?: boolean} = $props()
  let disclosure = $state<HTMLDetailsElement>()
  let summary = $state<HTMLElement>()
  function key(event: KeyboardEvent) {
    if (event.key === 'Escape' && disclosure?.open &&
        !(event.target instanceof Element && event.target.closest('dialog[open]'))) {
      event.stopPropagation()
      disclosure.open = false
      summary?.focus()
    }
  }
  $effect(() => {
    const element = disclosure
    if (!element) return
    element.addEventListener('keydown', key)
    return () => element.removeEventListener('keydown', key)
  })
</script>
<details class="fp-menu" bind:this={disclosure}>
  <summary class="fp-button" aria-label={iconOnly ? label : undefined} title={iconOnly ? label : undefined}
    data-icon-only={iconOnly ? '' : undefined} data-variant={iconOnly ? 'tertiary' : 'secondary'} bind:this={summary}>
    {#if trigger}{@render trigger()}{:else}{label}{/if}
  </summary>
  <div>{@render children()}</div>
</details>
<style>
  details { display:inline-block; position:relative; }
  summary:not([data-icon-only]) { display:list-item; }
  summary[data-icon-only] { display:inline-flex; list-style:none; }
  summary[data-icon-only]::marker { content:""; }
  summary[data-icon-only]::-webkit-details-marker { display:none; }
  div { background:var(--surface); border:1px solid var(--line); padding:.25rem; display:grid; gap:.25rem; }
</style>
