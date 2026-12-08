<script lang="ts">
  import type { App } from './state.svelte';
  import type { CondRuleType } from '../model/types';
  import { CONDITION_LABELS, operandCount } from '../model/conditions';

  let { app }: { app: App } = $props();

  // ------------------------------------------------------------ filter menu
  let values = $state<{ text: string; count: number; on: boolean }[]>([]);
  let search = $state('');
  let condType = $state<CondRuleType | ''>('');
  let condValues = $state(['', '']);
  let filterEl: HTMLDivElement | undefined = $state();
  let dropEl: HTMLDivElement | undefined = $state();

  $effect(() => {
    const fm = app.filterMenu;
    if (!fm) return;
    const f = app.sheet.meta.filter;
    if (!f) return;
    const counts = new Map<string, number>();
    for (let r = f.rect.r1 + 1; r <= f.rect.r2; r++) {
      const t = app.wb.displayText(app.sheetId, r, fm.col);
      counts.set(t, (counts.get(t) ?? 0) + 1);
    }
    const crit = f.criteria[fm.col];
    const hidden = new Set(crit?.hidden ?? []);
    values = [...counts].sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true })).slice(0, 5000).map(([text, count]) => ({ text, count, on: !hidden.has(text) }));
    condType = crit?.cond?.type ?? '';
    condValues = [...(crit?.cond?.values ?? []), '', ''].slice(0, 2);
    search = '';
  });

  const shown = $derived(values.filter((v) => !search || v.text.toLowerCase().includes(search.toLowerCase())));

  function applyFilter() {
    const fm = app.filterMenu;
    if (!fm) return;
    const hidden = values.filter((v) => !v.on).map((v) => v.text);
    const cond = condType ? { type: condType, values: condValues.slice(0, operandCount(condType)) } : undefined;
    app.setFilterCriterion(fm.col, { hidden, cond });
    app.filterMenu = null;
    app.focusGrid();
  }

  function outside(el: HTMLElement | undefined, close: () => void) {
    const h = (e: PointerEvent) => {
      if (el && !el.contains(e.target as Node)) close();
    };
    const t = setTimeout(() => window.addEventListener('pointerdown', h), 0);
    return () => {
      clearTimeout(t);
      window.removeEventListener('pointerdown', h);
    };
  }
  $effect(() => (app.filterMenu ? outside(filterEl, () => (app.filterMenu = null)) : undefined));
  $effect(() => (app.dropdown ? outside(dropEl, () => (app.dropdown = null)) : undefined));

  const COND_TYPES: CondRuleType[] = ['empty', 'notEmpty', 'textContains', 'textNotContains', 'textStarts', 'textEnds', 'eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'between', 'notBetween'];
  const left = (x: number, w: number) => Math.max(8, Math.min(x, window.innerWidth - w - 8));
</script>

{#if app.filterMenu}
  {@const fm = app.filterMenu}
  <div class="pop filter" bind:this={filterEl} style="left:{left(fm.x, 270)}px;top:{Math.min(fm.y, window.innerHeight - 480)}px" role="dialog" aria-label="Filter" data-testid="filter-menu">
    <button class="row" onclick={() => { app.sortFilter(fm.col, true); app.filterMenu = null; }}>Sort A → Z</button>
    <button class="row" onclick={() => { app.sortFilter(fm.col, false); app.filterMenu = null; }}>Sort Z → A</button>
    <hr />
    <label class="field">Filter by condition
      <select bind:value={condType}>
        <option value="">None</option>
        {#each COND_TYPES as t}<option value={t}>{CONDITION_LABELS[t]}</option>{/each}
      </select>
    </label>
    {#if condType}
      {#each Array(operandCount(condType)) as _, i}<input class="text" bind:value={condValues[i]} placeholder="Value" aria-label="Condition value" />{/each}
    {/if}
    <hr />
    <div class="field">Filter by values</div>
    <div class="links">
      <button onclick={() => values.forEach((v) => (v.on = true))}>Select all</button>
      <button onclick={() => values.forEach((v) => (v.on = false))}>Clear</button>
    </div>
    <input class="text" placeholder="Search" bind:value={search} aria-label="Search values" />
    <div class="vals">
      {#each shown as v}
        <label class="check"><input type="checkbox" bind:checked={v.on} /> {v.text === '' ? '(Blanks)' : v.text} <span class="cnt">{v.count}</span></label>
      {/each}
    </div>
    <div class="acts">
      <button class="btn" onclick={() => (app.filterMenu = null)}>Cancel</button>
      <button class="btn primary" onclick={applyFilter} data-testid="filter-ok">OK</button>
    </div>
  </div>
{/if}

{#if app.dropdown}
  {@const d = app.dropdown}
  <div class="pop list" bind:this={dropEl} style="left:{left(d.x, 200)}px;top:{Math.min(d.y, window.innerHeight - 260)}px" role="listbox" aria-label="Choose a value" data-testid="validation-dropdown">
    {#each d.items as item}
      <button class="row" role="option" aria-selected={app.wb.displayText(app.sheetId, d.row, d.col) === item} onclick={() => { app.pickDropdown(item); app.focusGrid(); }}>{item}</button>
    {/each}
    {#if !d.items.length}<div class="row muted">No items</div>{/if}
  </div>
{/if}

<style>
  .pop {
    position: fixed;
    z-index: 900;
    background: var(--menu-bg);
    border-radius: var(--radius-sm);
    box-shadow: var(--shadow-2);
    padding: var(--space-2) 0;
  }
  .filter {
    width: 270px;
    padding: var(--space-3);
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }
  .list {
    min-width: 180px;
    max-height: 250px;
    overflow: auto;
  }
  .row {
    display: block;
    width: 100%;
    border: 0;
    background: none;
    text-align: left;
    padding: var(--space-2) var(--space-4);
    cursor: pointer;
    font-size: var(--text-md);
  }
  .row:hover,
  .row[aria-selected='true'] {
    background: var(--color-hover);
  }
  hr {
    border: 0;
    border-top: 1px solid var(--color-border);
    width: 100%;
    margin: var(--space-1) 0;
  }
  .links {
    display: flex;
    gap: var(--space-4);
  }
  .links button {
    border: 0;
    background: none;
    color: var(--color-primary);
    cursor: pointer;
    padding: 0;
    font-size: var(--text-sm);
  }
  .vals {
    max-height: 180px;
    overflow: auto;
    display: flex;
    flex-direction: column;
    gap: 2px;
    font-size: var(--text-sm);
  }
  .cnt {
    margin-left: auto;
    color: var(--color-text-muted);
  }
  .acts {
    display: flex;
    justify-content: flex-end;
    gap: var(--space-2);
  }
  .acts .btn {
    height: 30px;
    padding: 0 var(--space-4);
  }
  .muted {
    color: var(--color-text-muted);
  }
</style>
