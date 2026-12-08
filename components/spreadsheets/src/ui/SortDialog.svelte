<script lang="ts">
  import type { App } from './state.svelte';
  import Modal from './Modal.svelte';
  import { colToName, rectName } from '../engine/types';

  let { app }: { app: App } = $props();
  const rect = app.currentRegion();
  let header = $state(typeof app.wb.value(app.sheetId, rect.r1, rect.c1) === 'string' && rect.r2 > rect.r1);
  let keys = $state([{ col: app.sel.active.col >= rect.c1 && app.sel.active.col <= rect.c2 ? app.sel.active.col : rect.c1, asc: true }]);
  const cols = Array.from({ length: rect.c2 - rect.c1 + 1 }, (_, i) => rect.c1 + i);
  const label = (c: number) => (header ? `${app.wb.displayText(app.sheetId, rect.r1, c) || 'Column ' + colToName(c)}` : `Column ${colToName(c)}`);

  function ok() {
    app.sortRange(rect, keys.map((k) => ({ col: Number(k.col), asc: k.asc })), header);
    app.dialog = null;
    app.focusGrid();
  }
</script>

<Modal title="Sort range {rectName(rect)}" onclose={() => (app.dialog = null)}>
  <label class="check"><input type="checkbox" bind:checked={header} /> Data has header row</label>
  {#each keys as k, i}
    <div class="row">
      <span>{i === 0 ? 'Sort by' : 'then by'}</span>
      <select class="text" bind:value={k.col}>
        {#each cols as c}<option value={c}>{label(c)}</option>{/each}
      </select>
      <label class="check"><input type="radio" name="o{i}" checked={k.asc} onchange={() => (k.asc = true)} /> A → Z</label>
      <label class="check"><input type="radio" name="o{i}" checked={!k.asc} onchange={() => (k.asc = false)} /> Z → A</label>
      {#if i > 0}<button class="btn" onclick={() => keys.splice(i, 1)}>Remove</button>{/if}
    </div>
  {/each}
  <div><button class="btn" onclick={() => keys.push({ col: cols[0], asc: true })}>Add another sort column</button></div>
  {#snippet actions()}
    <button class="btn" onclick={() => (app.dialog = null)}>Cancel</button>
    <button class="btn primary" onclick={ok}>Sort</button>
  {/snippet}
</Modal>

<style>
  .row {
    display: flex;
    align-items: center;
    gap: var(--space-4);
    flex-wrap: wrap;
  }
  .row span {
    width: 54px;
    color: var(--color-text-muted);
  }
  .row select {
    min-width: 150px;
  }
</style>
