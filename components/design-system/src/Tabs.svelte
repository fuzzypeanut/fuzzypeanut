<script lang="ts">
  import type { Snippet } from 'svelte'
  let {label, labels, panel}: {label: string; labels: string[]; panel: Snippet<[number]>} = $props()
  const id = $props.id()
  let active = $state(0)
  let tabs: HTMLButtonElement[] = []
  function keyboard(event: KeyboardEvent, index: number) {
    const target = event.key === 'Home' ? 0 : event.key === 'End' ? labels.length - 1 :
      event.key === 'ArrowLeft' ? (index - 1 + labels.length) % labels.length :
      event.key === 'ArrowRight' ? (index + 1) % labels.length : undefined
    if (target === undefined) return
    event.preventDefault()
    active = target
    tabs[target]?.focus()
  }
</script>
<div role="tablist" aria-label={label}>
  {#each labels as name, index}
    <button bind:this={tabs[index]} type="button" role="tab" id={`${id}-tab-${index}`}
      aria-controls={`${id}-panel`} aria-selected={active === index} tabindex={active === index ? 0 : -1}
      onclick={() => active = index} onkeydown={(event) => keyboard(event, index)}>{name}</button>
  {/each}
</div>
<div role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-tab-${active}`} tabindex="0">
  {@render panel(active)}
</div>
<style>
  [role=tablist] { display:flex; flex-wrap:wrap; gap:.25rem; border-bottom:1px solid var(--line); }
  button { color:var(--text); background:var(--surface); border:1px solid transparent; min-height:var(--control-height); padding:.25rem .65rem; }
  button[aria-selected=true] { border-color:var(--line); border-bottom:3px solid var(--accent); }
  [role=tabpanel] { padding:.75rem .25rem; }
</style>
