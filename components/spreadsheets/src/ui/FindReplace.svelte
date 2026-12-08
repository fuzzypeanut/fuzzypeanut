<script lang="ts">
  import type { App } from './state.svelte';
  import Modal from './Modal.svelte';

  let { app, replace = false }: { app: App; replace?: boolean } = $props();
  let query = $state('');
  let replacement = $state('');
  let matchCase = $state(false);
  let entireCell = $state(false);
  let regex = $state(false);
  let formulas = $state(false);
  let allSheets = $state(false);
  let status = $state('');

  const opts = () => ({ matchCase, entireCell, regex, formulas, allSheets });

  function find(dir: 1 | -1) {
    if (!query) return;
    const n = app.countMatches(query, opts());
    const m = app.find(query, opts(), dir);
    status = m ? `${n} match${n === 1 ? '' : 'es'} — at ${app.wb.sheetNameById(m.sheetId)}!${app.nameBoxText()}` : 'No matches found';
  }
  function doReplace(all: boolean) {
    if (!query) return;
    const n = app.replace(query, replacement, opts(), all);
    status = all ? `Replaced ${n} cell${n === 1 ? '' : 's'}` : n ? 'Replaced; moved to next match' : status;
  }
</script>

<Modal title={replace ? 'Find and replace' : 'Find'} onclose={() => { app.dialog = null; app.findMatch = null; app.focusGrid(); }} modal={false} width={420}>
  <label class="field">Find<input data-testid="find-input" bind:value={query} onkeydown={(e) => e.key === 'Enter' && find(e.shiftKey ? -1 : 1)} /></label>
  {#if replace}
    <label class="field">Replace with<input data-testid="replace-input" bind:value={replacement} /></label>
  {/if}
  <div class="opts">
    <label class="check"><input type="checkbox" bind:checked={allSheets} /> All sheets</label>
    <label class="check"><input type="checkbox" bind:checked={matchCase} /> Match case</label>
    <label class="check"><input type="checkbox" bind:checked={entireCell} /> Match entire cell contents</label>
    <label class="check"><input type="checkbox" bind:checked={regex} /> Search using regular expressions</label>
    <label class="check"><input type="checkbox" bind:checked={formulas} /> Also search within formulas</label>
  </div>
  <div class="status" aria-live="polite">{status}</div>
  {#snippet actions()}
    <button class="btn" onclick={() => find(-1)}>Previous</button>
    <button class="btn primary" onclick={() => find(1)}>Find</button>
    {#if replace}
      <button class="btn" disabled={app.readOnly} onclick={() => doReplace(false)}>Replace</button>
      <button class="btn" disabled={app.readOnly} onclick={() => doReplace(true)} data-testid="replace-all">Replace all</button>
    {/if}
  {/snippet}
</Modal>

<style>
  .opts {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }
  .status {
    min-height: 18px;
    font-size: var(--text-sm);
    color: var(--color-text-muted);
  }
</style>
