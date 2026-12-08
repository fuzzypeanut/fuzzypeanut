<script lang="ts">
  import type { App } from './state.svelte';
  import Icon from './Icon.svelte';
  import { plus, listIcon, caret } from './icons';
  import { tabMenu } from './menus';
  import { formatValue } from '../engine/format';

  let { app }: { app: App } = $props();
  let renaming = $state<string | null>(null);
  let renameText = $state('');
  let renameError = $state('');
  let dragId = $state<string | null>(null);
  let dropIndex = $state<number | null>(null);
  let statKey = $state<'sum' | 'avg' | 'count' | 'min' | 'max' | 'numbers'>('sum');

  const sheets = $derived.by(() => {
    void app.version;
    return app.wb.sheets.map((s) => ({ id: s.id, name: s.name, color: s.meta.tabColor }));
  });

  const stats = $derived(app.stats());
  const fmt = $derived.by(() => {
    void app.version;
    return app.wb.formatOf(app.sheetId, app.sel.active.row, app.sel.active.col);
  });
  const show = (n: number) => (Number.isFinite(n) ? formatValue(n, fmt && !/[dmyhs]/i.test(fmt) ? fmt : undefined).text : '');
  const statText = $derived.by(() => {
    if (!stats) return '';
    const map = {
      sum: `Sum: ${show(stats.sum)}`,
      avg: `Average: ${show(stats.avg)}`,
      count: `Count: ${stats.count}`,
      numbers: `Count numbers: ${stats.numbers}`,
      min: `Min: ${show(stats.min)}`,
      max: `Max: ${show(stats.max)}`,
    };
    if (!stats.numbers && statKey !== 'count') return map.count;
    return map[statKey];
  });

  function startRename(id: string, name: string) {
    if (app.readOnly) return;
    renaming = id;
    renameText = name;
    renameError = '';
  }
  function finishRename(commit: boolean) {
    if (!renaming) return;
    if (commit) {
      const err = app.renameSheet(renaming, renameText);
      if (err) {
        renameError = err;
        app.notify(err, 'error');
        return;
      }
    }
    renaming = null;
    app.focusGrid();
  }

  function tabContext(e: MouseEvent, id: string) {
    e.preventDefault();
    app.switchSheet(id);
    app.menu = { x: e.clientX, y: e.clientY - 260, items: tabMenu(app, id) };
  }

  function allSheets(e: MouseEvent) {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    app.menu = { x: r.left, y: r.top - 8 - Math.min(400, sheets.length * 32 + 12), items: sheets.map((s) => ({ label: s.name, checked: s.id === app.sheetId, action: () => app.switchSheet(s.id) })) };
  }

  function statsMenu(e: MouseEvent) {
    if (!stats) return;
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const items = (['sum', 'avg', 'min', 'max', 'count', 'numbers'] as const).map((k) => ({
      label: { sum: `Sum: ${show(stats.sum)}`, avg: `Average: ${show(stats.avg)}`, min: `Min: ${show(stats.min)}`, max: `Max: ${show(stats.max)}`, count: `Count: ${stats.count}`, numbers: `Count numbers: ${stats.numbers}` }[k],
      checked: statKey === k,
      action: () => (statKey = k),
    }));
    app.menu = { x: r.left - 60, y: r.top - 6 * 32 - 20, items };
  }

  function focusSelect(node: HTMLInputElement) {
    node.focus();
    node.select();
  }

  function drop(index: number) {
    if (dragId) app.moveSheet(dragId, index > app.wb.sheets.findIndex((s) => s.id === dragId) ? index - 1 : index);
    dragId = null;
    dropIndex = null;
  }
</script>

<footer class="bottom">
  <button class="ib" title="Add sheet" aria-label="Add sheet" data-testid="add-sheet" disabled={app.readOnly} onclick={() => app.addSheet()}><Icon path={plus} size={20} /></button>
  <button class="ib" title="All sheets" aria-label="All sheets" onclick={allSheets}><Icon path={listIcon} size={20} /></button>
  <div class="tabs" role="tablist" aria-label="Sheets">
    {#each sheets as s, i (s.id)}
      {#if dropIndex === i}<span class="drop-mark"></span>{/if}
      {#if renaming === s.id}
        <input
          class="rename"
          class:bad={!!renameError}
          bind:value={renameText}
          aria-label="Sheet name"
          use:focusSelect
          onkeydown={(e) => {
            if (e.key === 'Enter') finishRename(true);
            if (e.key === 'Escape') finishRename(false);
          }}
          onblur={() => finishRename(true)}
        />
      {:else}
        <button
          class="tab"
          class:active={s.id === app.sheetId}
          role="tab"
          aria-selected={s.id === app.sheetId}
          data-testid="sheet-tab"
          draggable={!app.readOnly}
          style={s.color ? `--tab-color:${s.color}` : ''}
          onclick={(e) => {
            app.switchSheet(s.id);
            if (e.detail <= 1) app.focusGrid();
          }}
          ondblclick={() => startRename(s.id, s.name)}
          oncontextmenu={(e) => tabContext(e, s.id)}
          ondragstart={(e) => {
            dragId = s.id;
            e.dataTransfer?.setData('text/plain', s.id);
          }}
          ondragover={(e) => {
            e.preventDefault();
            const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
            dropIndex = e.clientX < r.left + r.width / 2 ? i : i + 1;
          }}
          ondrop={(e) => {
            e.preventDefault();
            drop(dropIndex ?? i);
          }}
          ondragend={() => {
            dragId = null;
            dropIndex = null;
          }}
        >
          {s.name}
          <span class="tab-caret" role="presentation" onclick={(e) => { e.stopPropagation(); app.switchSheet(s.id); const r = (e.currentTarget as HTMLElement).getBoundingClientRect(); app.menu = { x: r.left, y: r.top - 260, items: tabMenu(app, s.id) }; }}><Icon path={caret} size={16} /></span>
        </button>
      {/if}
    {/each}
    {#if dropIndex === sheets.length}<span class="drop-mark"></span>{/if}
  </div>
  <div class="status">
    {#if app.wb.lastStats}
      <span class="calc" title="Time of the last recalculation">Recalc {app.wb.lastStats.evaluated.toLocaleString()} cells in {app.wb.lastStats.ms.toFixed(1)} ms</span>
    {/if}
    {#if stats}
      <button class="stat" onclick={statsMenu} data-testid="selection-stats">{statText}<Icon path={caret} size={16} /></button>
    {/if}
    <span class="zoom">
      <button class="ib small" aria-label="Zoom out" onclick={() => app.setZoom(app.zoom - 0.1)}>−</button>
      <input type="range" min="50" max="200" step="5" value={Math.round(app.zoom * 100)} aria-label="Zoom level" oninput={(e) => app.setZoom(Number((e.currentTarget as HTMLInputElement).value) / 100)} />
      <button class="ib small" aria-label="Zoom in" onclick={() => app.setZoom(app.zoom + 0.1)}>+</button>
      <span class="zv">{Math.round(app.zoom * 100)}%</span>
    </span>
  </div>
</footer>

<style>
  .bottom {
    display: flex;
    align-items: center;
    height: 40px;
    padding: 0 var(--space-3);
    background: var(--tab-bar-bg);
    border-top: 1px solid var(--color-border);
    gap: var(--space-1);
    flex: none;
  }
  .ib {
    display: grid;
    place-items: center;
    width: 32px;
    height: 32px;
    border: 0;
    border-radius: 50%;
    background: none;
    color: var(--color-text-muted);
    cursor: pointer;
    flex: none;
  }
  .ib:hover {
    background: var(--color-hover);
  }
  .ib.small {
    width: 22px;
    height: 22px;
    font-size: 16px;
  }
  .tabs {
    display: flex;
    align-items: center;
    gap: 2px;
    overflow-x: auto;
    flex: 1;
    min-width: 0;
    scrollbar-width: thin;
    padding: 0 var(--space-2);
  }
  .tab {
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: 2px;
    height: 32px;
    padding: 0 var(--space-2) 0 var(--space-4);
    border: 0;
    border-radius: var(--radius-sm);
    background: none;
    color: var(--color-text-muted);
    font-size: var(--text-md);
    white-space: nowrap;
    cursor: pointer;
    flex: none;
  }
  .tab:hover {
    background: var(--color-hover);
  }
  .tab.active {
    background: var(--color-active);
    color: var(--color-primary);
    font-weight: bold;
  }
  .tab::after {
    content: '';
    position: absolute;
    left: 8px;
    right: 8px;
    bottom: 0;
    height: 3px;
    border-radius: 2px;
    background: var(--tab-color, transparent);
  }
  .tab-caret {
    display: inline-grid;
    opacity: 0.7;
  }
  .rename {
    height: 28px;
    width: 140px;
    border: 2px solid var(--color-focus);
    border-radius: var(--radius-sm);
    padding: 0 var(--space-2);
    background: var(--color-bg);
  }
  .rename.bad {
    border-color: var(--color-danger);
  }
  .drop-mark {
    width: 2px;
    height: 24px;
    background: var(--color-primary);
  }
  .status {
    display: flex;
    align-items: center;
    gap: var(--space-4);
    font-size: var(--text-sm);
    color: var(--color-text-muted);
    flex: none;
  }
  .stat {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    border: 1px solid var(--color-border);
    border-radius: var(--radius-sm);
    background: var(--color-bg);
    padding: 3px var(--space-3);
    font-size: var(--text-sm);
    cursor: pointer;
  }
  .zoom {
    display: inline-flex;
    align-items: center;
    gap: var(--space-1);
  }
  .zoom input {
    width: 90px;
  }
  .zv {
    width: 38px;
    text-align: right;
  }
  @media (max-width: 900px) {
    .calc,
    .zoom input {
      display: none;
    }
  }
  @media (max-width: 600px) {
    .zoom {
      display: none;
    }
  }
</style>
