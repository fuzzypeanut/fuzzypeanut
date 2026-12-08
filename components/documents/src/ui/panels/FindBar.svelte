<script lang="ts">
  import { findState, gotoMatch, replaceAll, replaceCurrent, setFindQuery, type FindQuery } from '../../engine/find';
  import type { AppState } from '../../state/app.svelte';
  import { ChevronDown, ChevronUp, X, Replace, CaseSensitive } from '../icons';

  let { app }: { app: AppState } = $props();
  let text = $state('');
  let replacement = $state('');
  let matchCase = $state(false);
  let wholeWord = $state(false);
  let regex = $state(false);

  const fs = $derived(app.ed ? findState(app.ed) : undefined);
  const count = $derived(fs?.matches.length ?? 0);
  const current = $derived(fs && fs.current >= 0 ? fs.current + 1 : 0);

  // Seed the query from the selection when opening.
  let seeded = false;
  $effect(() => {
    if (seeded || !app.ed) return;
    seeded = true;
    const { from, to, empty } = app.ed.selection;
    if (!empty && to - from < 200) {
      const t = app.ed.doc.textBetween(from, to, ' ');
      if (!t.includes('\n')) text = t;
    }
  });

  $effect(() => {
    const q: FindQuery = { text, matchCase, wholeWord, regex };
    if (!app.editor) return;
    setFindQuery(q)(app.editor.state, app.editor.view.dispatch);
  });

  function go(dir: 1 | -1) {
    if (!app.editor) return;
    gotoMatch(dir)(app.editor.state, app.editor.view.dispatch);
  }

  function doReplace() {
    if (app.readOnly || !app.editor) return;
    if (!fs || fs.current < 0) return go(1);
    app.run(replaceCurrent(replacement), false);
  }

  function doReplaceAll() {
    if (app.readOnly || !app.editor) return;
    const n = count;
    if (app.run(replaceAll(replacement), false)) app.toast(`Replaced ${n} occurrence${n === 1 ? '' : 's'}.`);
  }
</script>

<div class="find fp-floating-panel" role="search" aria-label="Find and replace">
  <div class="row">
    <input
      id="fp-find-input"
      class="fp-editor-input"
      placeholder="Find in document"
      aria-label="Find"
      bind:value={text}
      onkeydown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          go(e.shiftKey ? -1 : 1);
        } else if (e.key === 'Escape') app.closeFind();
      }}
    />
    <span class="count" aria-live="polite">{text ? (fs?.error ? 'Invalid pattern' : `${current} of ${count}`) : ''}</span>
    <button type="button" class="fp-icon-btn" title="Previous (Shift+Enter)" aria-label="Previous match" disabled={!count} onclick={() => go(-1)}><ChevronUp size={18} /></button>
    <button type="button" class="fp-icon-btn" title="Next (Enter)" aria-label="Next match" disabled={!count} onclick={() => go(1)}><ChevronDown size={18} /></button>
    <button
      type="button"
      class="fp-icon-btn"
      class:is-active={app.findReplace}
      title="Replace"
      aria-label="Show replace"
      aria-pressed={app.findReplace}
      disabled={app.readOnly}
      onclick={() => (app.findReplace = !app.findReplace)}><Replace size={18} /></button
    >
    <button type="button" class="fp-icon-btn" title="Close (Esc)" aria-label="Close find" onclick={() => app.closeFind()}><X size={18} /></button>
  </div>
  <div class="opts">
    <label class="fp-check"><input type="checkbox" bind:checked={matchCase} /> <CaseSensitive size={16} /> Match case</label>
    <label class="fp-check"><input type="checkbox" bind:checked={wholeWord} /> Whole words</label>
    <label class="fp-check"><input type="checkbox" bind:checked={regex} /> Regular expressions</label>
  </div>
  {#if app.findReplace && !app.readOnly}
    <div class="row">
      <input
        class="fp-editor-input"
        placeholder="Replace with"
        aria-label="Replace with"
        bind:value={replacement}
        onkeydown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            doReplace();
          } else if (e.key === 'Escape') app.closeFind();
        }}
      />
      <button type="button" class="fp-btn fp-btn-sm" disabled={!count} onclick={doReplace}>Replace</button>
      <button type="button" class="fp-btn fp-btn-sm fp-btn-primary" disabled={!count} onclick={doReplaceAll}>Replace all</button>
    </div>
  {/if}
</div>

<style>
  .find {
    position: absolute;
    top: 8px;
    right: 24px;
    z-index: 40;
    width: min(460px, calc(100% - 16px));
    display: grid;
    gap: 8px;
    padding: 12px;
    background: var(--fp-surface);
    border-radius: var(--fp-radius-md);
    box-shadow: var(--fp-shadow-2);
  }
  .row {
    display: flex;
    align-items: center;
    gap: 4px;
  }
  .row .fp-editor-input {
    flex: 1;
    min-width: 0;
  }
  .count {
    min-width: 56px;
    text-align: center;
    font-size: var(--fp-text-sm);
    color: var(--fp-text-muted);
    white-space: nowrap;
  }
  .opts {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 14px;
    font-size: var(--fp-text-sm);
    color: var(--fp-text-muted);
  }
  .opts .fp-check {
    gap: 4px;
  }
</style>
