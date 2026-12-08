<script lang="ts">
  let {label, grid, onchange}: {label:string; grid:boolean; onchange:(grid:boolean)=>void} = $props()
</script>

<div class="layout" role="group" aria-label={label}>
  <button type="button" aria-label="List view" title="List view" aria-pressed={!grid} onclick={() => onchange(false)}>
    <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M4 5h12M4 10h12M4 15h12"/></svg>
  </button>
  <button type="button" aria-label="Grid view" title="Grid view" aria-pressed={grid} onclick={() => onchange(true)}>
    <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M4 4h4v4H4zm8 0h4v4h-4zm-8 8h4v4H4zm8 0h4v4h-4z"/></svg>
  </button>
</div>

<style>
  .layout { display:inline-flex; gap:.25rem; }
  button { display:grid; place-items:center; min-width:2rem; min-height:var(--control-height, 2rem);
    border:1px solid var(--divider); border-radius:var(--radius); color:var(--text); background:var(--surface); cursor:pointer; }
  button[aria-pressed=true] { color:var(--accent); background:var(--selected); }
  svg { inline-size:1.125rem; block-size:1.125rem; }
</style>
