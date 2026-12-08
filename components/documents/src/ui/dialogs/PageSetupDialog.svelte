<script lang="ts">
  import Modal from '../controls/Modal.svelte';
  import { PAPER_SIZES, validateMargins, measurementUnits, type PageSetup, type PaperSizeId, DEFAULT_PAGE } from '../../model/page';
  import { setPageSetup } from '../../engine/commands';
  import { round } from '../../model/units';
  import type { AppState } from '../../state/app.svelte';

  let { app, onclose }: { app: AppState; onclose: () => void } = $props();
  // svelte-ignore state_referenced_locally
  const current = app.ed!.doc.attrs.page as PageSetup;

  let size: PaperSizeId = $state(current.size);
  let orientation = $state(current.orientation);
  let color = $state(current.color);
  const units = $derived(measurementUnits({ ...current, size }));
  const factor = $derived(units === 'in' ? 72 : 72 / 2.54);
  // Margins are edited in the paper's units; stored in pt.
  let m = $state({ ...current.margins });
  let edits = $state({
    top: '',
    right: '',
    bottom: '',
    left: '',
  });
  $effect(() => {
    const f = factor;
    edits = {
      top: String(round(m.top / f, 2)),
      right: String(round(m.right / f, 2)),
      bottom: String(round(m.bottom / f, 2)),
      left: String(round(m.left / f, 2)),
    };
  });

  const next = $derived.by((): PageSetup => {
    const parse = (v: string, old: number) => {
      const n = parseFloat(v);
      return Number.isFinite(n) ? round(n * factor, 2) : old;
    };
    return {
      size,
      orientation,
      color,
      margins: { top: parse(edits.top, m.top), right: parse(edits.right, m.right), bottom: parse(edits.bottom, m.bottom), left: parse(edits.left, m.left) },
    };
  });
  const error = $derived(validateMargins(next));

  function apply() {
    if (error) return;
    onclose();
    app.run(setPageSetup(next));
  }
  function setDefault() {
    if (error) return;
    localStorage.setItem('fp-default-page', JSON.stringify(next));
    app.toast('Saved as the default for new documents.');
  }
  function reset() {
    size = DEFAULT_PAGE.size;
    orientation = DEFAULT_PAGE.orientation;
    color = DEFAULT_PAGE.color;
    m = { ...DEFAULT_PAGE.margins };
  }
</script>

<Modal title="Page setup" {onclose} onsubmit={apply} width={520}>
  <fieldset class="orient">
    <legend>Orientation</legend>
    <label class="fp-check"><input type="radio" bind:group={orientation} value="portrait" /> Portrait</label>
    <label class="fp-check"><input type="radio" bind:group={orientation} value="landscape" /> Landscape</label>
  </fieldset>
  <div class="cols">
    <div class="left">
      <label class="fp-editor-field"
        ><span>Paper size</span>
        <select class="fp-select" bind:value={size}>
          {#each Object.entries(PAPER_SIZES) as [id, p] (id)}
            <option value={id}>{p.label}</option>
          {/each}
        </select>
      </label>
      <label class="fp-editor-field"
        ><span>Page colour</span>
        <input type="color" class="color" bind:value={color} />
      </label>
    </div>
    <div class="margins">
      <span class="mh">Margins ({units === 'in' ? 'inches' : 'centimetres'})</span>
      {#each ['top', 'bottom', 'left', 'right'] as const as k (k)}
        <label class="mrow"><span>{k[0].toUpperCase() + k.slice(1)}</span><input class="fp-editor-input" inputmode="decimal" bind:value={edits[k]} aria-label="{k} margin" /></label>
      {/each}
    </div>
  </div>
  {#if error}<p class="err" role="alert">{error}</p>{/if}
  {#snippet actions()}
    <button type="button" class="fp-btn fp-btn-text" onclick={reset}>Reset</button>
    <button type="button" class="fp-btn fp-btn-text" disabled={!!error} onclick={setDefault}>Set as default</button>
    <span style="flex:1"></span>
    <button type="button" class="fp-btn fp-btn-text" onclick={onclose}>Cancel</button>
    <button type="button" class="fp-btn fp-btn-primary" disabled={!!error} onclick={apply}>OK</button>
  {/snippet}
</Modal>

<style>
  .orient {
    border: none;
    padding: 0;
    margin: 0;
    display: flex;
    gap: 24px;
  }
  .orient legend {
    font-size: var(--fp-text-sm);
    font-weight: 600;
    color: var(--fp-text-muted);
    margin-bottom: 8px;
    padding: 0;
  }
  .cols {
    display: grid;
    grid-template-columns: 1fr 180px;
    gap: 24px;
  }
  .left {
    display: grid;
    gap: 16px;
    align-content: start;
  }
  .color {
    width: 56px;
    height: 32px;
    border: 1px solid var(--fp-border-strong);
    border-radius: 4px;
    padding: 2px;
    background: none;
  }
  .margins {
    display: grid;
    gap: 8px;
  }
  .mh {
    font-size: var(--fp-text-sm);
    font-weight: 600;
    color: var(--fp-text-muted);
  }
  .mrow {
    display: grid;
    grid-template-columns: 60px 1fr;
    align-items: center;
    gap: 8px;
  }
  .mrow .fp-editor-input {
    height: 32px;
  }
  .err {
    margin: 0;
    color: var(--fp-danger);
    font-size: var(--fp-text-sm);
  }
  @media (max-width: 520px) {
    .cols {
      grid-template-columns: 1fr;
    }
  }
</style>
