<script lang="ts">
  import { ed } from '../editor/store.svelte';
  import * as A from '../editor/actions';
  import Icon from './Icon.svelte';

  const hiddenCount = $derived(ed.doc.slides.filter((s) => s.hidden).length);
  const where = $derived.by(() => {
    if (ed.mode === 'master' && ed.masterTarget) {
      const t = ed.masterTarget;
      const name = t.kind === 'master' ? ed.doc.masters.find((m) => m.id === t.id)?.name : ed.doc.layouts.find((l) => l.id === t.id)?.name;
      return `Editing ${t.kind}: ${name ?? ''}`;
    }
    return `Slide ${ed.slideIndex + 1} of ${ed.doc.slides.length}${hiddenCount ? ` (${hiddenCount} skipped)` : ''}`;
  });
  const sel = $derived(ed.editing ? 'Editing text' : ed.selection.length ? `${ed.selection.length} selected` : '');
  const zoomPct = $derived(Math.round(ed.effectiveZoom * 100));
</script>

<footer class="statusbar" aria-label="Status">
  <span data-testid="status-where">{where}</span>
  {#if sel}<span class="sep">·</span><span>{sel}</span>{/if}
  <span class="sep">·</span>
  <span>{ed.doc.theme.name}</span>
  <span class="grow"></span>
  {#if ed.mode === 'slides'}
    <button class="sb-btn" class:on={ed.ui.notes} aria-pressed={ed.ui.notes} onclick={() => { ed.ui.notes = !ed.ui.notes; ed.savePrefs(); }}><Icon name="notes" size={14} /> Notes</button>
  {/if}
  <button class="sb-btn" aria-label="Zoom out" onclick={() => A.zoomBy(0.8)}><Icon name="minus" size={14} /></button>
  <button class="sb-btn zoom" title="Fit to window" onclick={() => A.setZoom(null)}>{ed.zoom === null ? `Fit (${zoomPct}%)` : `${zoomPct}%`}</button>
  <button class="sb-btn" aria-label="Zoom in" onclick={() => A.zoomBy(1.25)}><Icon name="plus" size={14} /></button>
</footer>

<style>
  .statusbar {
    flex: none;
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    height: 26px;
    padding: 0 var(--sp-3);
    border-top: 1px solid var(--c-border);
    background: var(--c-bg);
    color: var(--c-text-2);
    font-size: var(--fs-xs);
    white-space: nowrap;
    overflow: hidden;
  }
  .sep {
    color: var(--c-text-3);
  }
  .grow {
    flex: 1;
  }
  .sb-btn {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    height: 20px;
    padding: 0 6px;
    border: 0;
    border-radius: var(--radius-sm);
    background: none;
    color: inherit;
    font: inherit;
    cursor: pointer;
  }
  .sb-btn:hover {
    background: var(--c-hover);
  }
  .sb-btn.on {
    color: var(--c-active-text);
  }
  .zoom {
    min-width: 64px;
    justify-content: center;
  }
  @media (max-width: 700px) {
    .statusbar > span:nth-child(n + 2):not(.grow) {
      display: none;
    }
  }
</style>
