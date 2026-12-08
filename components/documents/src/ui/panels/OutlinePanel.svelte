<script lang="ts">
  import { TextSelection } from 'prosemirror-state';
  import { documentOutline } from '../../model/outline';
  import type { AppState } from '../../state/app.svelte';
  import { X } from '../icons';

  let { app }: { app: AppState } = $props();
  const entries = $derived(app.ed ? documentOutline(app.ed.doc) : []);
  const current = $derived.by(() => {
    const pos = app.ed?.selection.from ?? 0;
    let idx = -1;
    entries.forEach((e, i) => {
      if (e.pos <= pos) idx = i;
    });
    return idx;
  });
  const minLevel = $derived(entries.reduce((m, e) => Math.min(m, e.level), 6));

  function go(pos: number) {
    const ed = app.editor;
    if (!ed) return;
    const view = ed.view;
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos + 1)));
    view.focus();
    const dom = view.nodeDOM(pos) as HTMLElement | null;
    dom?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }
</script>

<aside class="fp-outline" aria-label="Document outline">
  <div class="head">
    <h2>Outline</h2>
    <button type="button" class="fp-icon-btn" aria-label="Close outline" title="Close outline" onclick={() => ((app.showOutline = false), app.savePrefs())}><X size={18} /></button>
  </div>
  {#if entries.length}
    <ul>
      {#each entries as e, i (e.pos)}
        <li>
          <button type="button" class:on={i === current} style:padding-left="{12 + (e.level - minLevel) * 14}px" class:title={e.level === 0} onclick={() => go(e.pos)} title={e.text}>{e.text}</button>
        </li>
      {/each}
    </ul>
  {:else}
    <p class="empty">Headings you add to the document will appear here.</p>
  {/if}
</aside>

<style>
  .fp-outline {
    width: var(--fp-outline-w);
    flex: none;
    overflow: auto;
    padding: 12px 8px 24px 12px;
    background: var(--fp-canvas);
    border-right: 1px solid var(--fp-border);
  }
  .head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0 0 8px 8px;
  }
  h2 {
    margin: 0;
    font-size: var(--fp-text-md);
    font-weight: 600;
    color: var(--fp-text-muted);
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  li button {
    display: block;
    width: 100%;
    text-align: left;
    border: none;
    background: none;
    padding: 6px 8px;
    border-radius: 0 16px 16px 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    font-size: var(--fp-text-md);
    color: var(--fp-text);
  }
  li button:hover {
    background: var(--fp-hover);
  }
  li button.on {
    color: var(--fp-accent);
    background: var(--fp-active);
    font-weight: 600;
  }
  li button.title {
    font-weight: 600;
  }
  .empty {
    color: var(--fp-text-muted);
    font-size: var(--fp-text-sm);
    padding: 0 8px;
    line-height: 1.5;
  }
  @media (max-width: 860px) {
    .fp-outline {
      position: absolute;
      z-index: 30;
      top: 0;
      bottom: 0;
      left: 0;
      box-shadow: var(--fp-shadow-2);
    }
  }
</style>
