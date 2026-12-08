<script lang="ts">
  import type { App } from '../state.svelte';
  import type { Chart, ChartType } from '../../model/types';
  import { parseRangeRef } from '../../model/a1';
  import { PALETTE } from '../../model/chartdata';

  let { app }: { app: App } = $props();
  const chart = $derived.by(() => {
    void app.version;
    return app.sheet.meta.charts.find((c) => c.id === app.selectedChart) ?? null;
  });
  let range = $state('');
  let title = $state('');
  let xTitle = $state('');
  let yTitle = $state('');
  let err = $state('');
  $effect(() => {
    if (chart) {
      range = chart.range;
      title = chart.title;
      xTitle = chart.xTitle ?? '';
      yTitle = chart.yTitle ?? '';
    }
  });

  function set(patch: Partial<Chart>, label = 'Edit chart') {
    if (chart) app.updateChart(chart.id, patch, label);
  }
  function setRange() {
    if (!parseRangeRef(range)) {
      err = 'Enter a range like A1:C12 or Sheet2!A1:B20.';
      return;
    }
    err = '';
    if (chart && range !== chart.range) set({ range }, 'Chart data range');
  }
  const TYPES: [ChartType, string][] = [['column', 'Column'], ['bar', 'Bar'], ['line', 'Line'], ['area', 'Area'], ['pie', 'Pie'], ['scatter', 'Scatter']];
</script>

{#if !chart}
  <p class="muted">Select a chart on the sheet to edit it, or insert one from the toolbar.</p>
  <button class="btn" disabled={app.readOnly} onclick={() => app.insertChart()}>Insert chart</button>
{:else}
  <div class="form">
    <label class="field">Chart type
      <select value={chart.type} data-testid="chart-type" disabled={app.readOnly} onchange={(e) => set({ type: (e.currentTarget as HTMLSelectElement).value as ChartType }, 'Chart type')}>
        {#each TYPES as [v, l]}<option value={v}>{l}</option>{/each}
      </select>
    </label>
    <label class="field">Data range<input bind:value={range} onblur={setRange} onkeydown={(e) => e.key === 'Enter' && setRange()} readonly={app.readOnly} data-testid="chart-range" /></label>
    {#if err}<div class="err">{err}</div>{/if}
    <label class="check"><input type="checkbox" checked={chart.headers} disabled={app.readOnly} onchange={(e) => set({ headers: (e.currentTarget as HTMLInputElement).checked })} /> Use first row as headers</label>
    <label class="check"><input type="checkbox" checked={chart.labels} disabled={app.readOnly || chart.type === 'scatter'} onchange={(e) => set({ labels: (e.currentTarget as HTMLInputElement).checked })} /> Use first column as labels</label>
    {#if chart.type === 'column' || chart.type === 'bar' || chart.type === 'area'}
      <label class="check"><input type="checkbox" checked={!!chart.stacked} disabled={app.readOnly} onchange={(e) => set({ stacked: (e.currentTarget as HTMLInputElement).checked })} /> Stacked</label>
    {/if}
    <label class="field">Title<input bind:value={title} readonly={app.readOnly} onblur={() => title !== chart.title && set({ title }, 'Chart title')} onkeydown={(e) => e.key === 'Enter' && set({ title }, 'Chart title')} /></label>
    {#if chart.type !== 'pie'}
      <label class="field">Horizontal axis title<input bind:value={xTitle} readonly={app.readOnly} onblur={() => xTitle !== (chart.xTitle ?? '') && set({ xTitle })} /></label>
      <label class="field">Vertical axis title<input bind:value={yTitle} readonly={app.readOnly} onblur={() => yTitle !== (chart.yTitle ?? '') && set({ yTitle })} /></label>
    {/if}
    <label class="field">Legend
      <select value={chart.legend} disabled={app.readOnly} onchange={(e) => set({ legend: (e.currentTarget as HTMLSelectElement).value as Chart['legend'] })}>
        <option value="bottom">Bottom</option><option value="right">Right</option><option value="none">None</option>
      </select>
    </label>
    <div class="field">Series colours
      <div class="colors">
        {#each (chart.colors?.length ? chart.colors : PALETTE).slice(0, 6) as c, i}
          <input type="color" value={c} disabled={app.readOnly} aria-label="Series {i + 1} colour" onchange={(e) => {
            const cols = [...(chart.colors?.length ? chart.colors : PALETTE)];
            cols[i] = (e.currentTarget as HTMLInputElement).value;
            set({ colors: cols }, 'Chart colours');
          }} />
        {/each}
      </div>
    </div>
    <div class="row2">
      <label class="field">Width<input type="number" min="160" value={chart.w} readonly={app.readOnly} onchange={(e) => set({ w: Math.max(160, Number((e.currentTarget as HTMLInputElement).value)) })} /></label>
      <label class="field">Height<input type="number" min="120" value={chart.h} readonly={app.readOnly} onchange={(e) => set({ h: Math.max(120, Number((e.currentTarget as HTMLInputElement).value)) })} /></label>
    </div>
    <button class="btn danger" disabled={app.readOnly} onclick={() => app.deleteChart(chart.id)}>Delete chart</button>
  </div>
{/if}

<style>
  .form {
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
  }
  .muted {
    color: var(--color-text-muted);
  }
  .colors {
    display: flex;
    gap: var(--space-2);
  }
  .colors input {
    width: 32px;
    height: 26px;
    border: 0;
    padding: 0;
    background: none;
  }
  .row2 {
    display: flex;
    gap: var(--space-3);
  }
  .row2 .field {
    flex: 1;
  }
  .row2 input {
    width: 100%;
  }
  .err {
    color: var(--color-danger);
    font-size: var(--text-sm);
  }
  .danger {
    color: var(--color-danger);
  }
</style>
