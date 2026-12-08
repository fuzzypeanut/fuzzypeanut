<script lang="ts">
  import type { Snippet } from 'svelte'
  let {left, right, label = 'Pane width'}: {left: Snippet; right: Snippet; label?: string} = $props()
  let width = $state(50)
</script>
<label>{label}<input type="range" min="25" max="75" bind:value={width}></label>
<div class="split" style:--first={`${width}%`}>
  <div>{@render left()}</div><div>{@render right()}</div>
</div>
<style>
  label { display:flex; flex-wrap:wrap; gap:.5rem; align-items:center; }
  .split { display:grid; grid-template-columns:minmax(0,var(--first)) minmax(0,1fr); border:1px solid var(--line); }
  .split > div { padding:.5rem; overflow-wrap:anywhere; }
  .split > div + div { border-inline-start:1px solid var(--line); }
  @media (max-width:40rem) {
    label { display:none; }
    .split { grid-template-columns:minmax(0,1fr); }
    .split > div + div { border-inline-start:0; border-top:1px solid var(--line); }
  }
</style>
