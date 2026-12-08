<script lang="ts">
  import type { Chart } from '../model/types';
  import { niceScale, tickLabel, PALETTE, type ChartData } from '../model/chartdata';

  let { chart, data }: { chart: Chart; data: ChartData } = $props();

  const W = $derived(chart.w);
  const H = $derived(chart.h);
  const colors = $derived(chart.colors?.length ? chart.colors : PALETTE);
  const titleH = $derived(chart.title ? 30 : 10);
  const legendBottom = $derived(chart.legend === 'bottom' && chart.type !== 'scatter' ? 28 : 0);
  const legendRight = $derived(chart.legend === 'right' ? 130 : 0);
  const pad = { l: 56, r: 16, t: 8, b: 34 };
  const plot = $derived({
    x: pad.l,
    y: titleH + pad.t,
    w: Math.max(10, W - pad.l - pad.r - legendRight),
    h: Math.max(10, H - titleH - pad.t - pad.b - legendBottom),
  });
  const n = $derived(data.categories.length);

  const scale = $derived.by(() => {
    let min = Infinity, max = -Infinity;
    if (chart.stacked && (chart.type === 'column' || chart.type === 'bar' || chart.type === 'area')) {
      for (let i = 0; i < n; i++) {
        let pos = 0, neg = 0;
        for (const s of data.series) {
          const v = s.values[i] ?? 0;
          if (v >= 0) pos += v;
          else neg += v;
        }
        max = Math.max(max, pos);
        min = Math.min(min, neg);
      }
    } else
      for (const s of data.series)
        for (const v of s.values)
          if (v !== null) {
            if (v < min) min = v;
            if (v > max) max = v;
          }
    if (chart.type !== 'line' && chart.type !== 'scatter') {
      min = Math.min(0, min);
      max = Math.max(0, max);
    }
    return niceScale(min, max);
  });

  const xScale = $derived.by(() => {
    if (chart.type !== 'scatter') return null;
    const xs = data.xValues.filter((x): x is number => x !== null);
    return niceScale(xs.reduce((a, b) => Math.min(a, b), Infinity), xs.reduce((a, b) => Math.max(a, b), -Infinity));
  });

  const ticks = $derived.by(() => {
    const out: number[] = [];
    for (let v = scale.min; v <= scale.max + scale.step / 2; v += scale.step) out.push(+v.toPrecision(12));
    return out;
  });
  const xTicks = $derived.by(() => {
    if (!xScale) return [];
    const out: number[] = [];
    for (let v = xScale.min; v <= xScale.max + xScale.step / 2; v += xScale.step) out.push(+v.toPrecision(12));
    return out;
  });

  // value → pixel along the value axis
  const vy = (v: number) => plot.y + plot.h - ((v - scale.min) / (scale.max - scale.min || 1)) * plot.h;
  const vx = (v: number) => plot.x + ((v - scale.min) / (scale.max - scale.min || 1)) * plot.w;
  const sx = (v: number) => (xScale ? plot.x + ((v - xScale.min) / (xScale.max - xScale.min || 1)) * plot.w : 0);
  const band = $derived((chart.type === 'bar' ? plot.h : plot.w) / Math.max(1, n));
  const labelEvery = $derived(Math.max(1, Math.ceil(n / Math.max(1, Math.floor((chart.type === 'bar' ? plot.h / 16 : plot.w / 60))))));

  function linePath(values: (number | null)[]): string {
    let d = '';
    let pen = false;
    values.forEach((v, i) => {
      if (v === null) {
        pen = false;
        return;
      }
      const x = plot.x + band * (i + 0.5);
      d += `${pen ? 'L' : 'M'}${x.toFixed(1)},${vy(v).toFixed(1)}`;
      pen = true;
    });
    return d;
  }

  function areaPath(values: (number | null)[], base: number[]): string {
    if (!n) return '';
    const top = values.map((v, i) => [plot.x + band * (i + 0.5), vy((v ?? 0) + base[i])]);
    const bottom = base.map((b, i) => [plot.x + band * (i + 0.5), vy(b)]).reverse();
    return 'M' + [...top, ...bottom].map((p) => p.map((x) => x.toFixed(1)).join(',')).join('L') + 'Z';
  }

  const stackBase = $derived.by(() => {
    const out: number[][] = [];
    const pos = new Array(n).fill(0);
    const neg = new Array(n).fill(0);
    for (const s of data.series) {
      const b: number[] = [];
      for (let i = 0; i < n; i++) {
        const v = s.values[i] ?? 0;
        if (v >= 0) {
          b.push(pos[i]);
          pos[i] += v;
        } else {
          b.push(neg[i]);
          neg[i] += v;
        }
      }
      out.push(b);
    }
    return out;
  });

  const pie = $derived.by(() => {
    if (chart.type !== 'pie') return [];
    const vals = (data.series[0]?.values ?? []).map((v) => Math.max(0, v ?? 0));
    const total = vals.reduce((a, b) => a + b, 0) || 1;
    const cx = plot.x - pad.l + (W - legendRight) / 2;
    const cy = plot.y + plot.h / 2;
    const r = Math.max(10, Math.min((W - legendRight) / 2 - 16, plot.h / 2 + 10));
    let a0 = -Math.PI / 2;
    return vals.map((v, i) => {
      const a1 = a0 + (v / total) * Math.PI * 2;
      const large = a1 - a0 > Math.PI ? 1 : 0;
      const p = (a: number) => `${(cx + r * Math.cos(a)).toFixed(1)},${(cy + r * Math.sin(a)).toFixed(1)}`;
      const d = v >= total - 1e-9 ? `M${cx - r},${cy}a${r},${r} 0 1,0 ${2 * r},0a${r},${r} 0 1,0 ${-2 * r},0` : `M${cx},${cy}L${p(a0)}A${r},${r} 0 ${large},1 ${p(a1)}Z`;
      const mid = (a0 + a1) / 2;
      const out = { d, color: colors[i % colors.length], label: `${((v / total) * 100).toFixed(1)}%`, lx: cx + r * 0.65 * Math.cos(mid), ly: cy + r * 0.65 * Math.sin(mid), big: v / total > 0.05 };
      a0 = a1;
      return out;
    });
  });

  const legendItems = $derived(chart.type === 'pie' ? data.categories.map((c, i) => ({ name: c, color: colors[i % colors.length] })) : data.series.map((s, i) => ({ name: s.name, color: colors[i % colors.length] })));
</script>

<svg viewBox="0 0 {W} {H}" width="100%" height="100%" role="img" aria-label={chart.title || 'Chart'} font-family="Arial, sans-serif">
  <rect x="0" y="0" width={W} height={H} fill="var(--grid-bg)" />
  {#if chart.title}
    <text x={W / 2} y="21" text-anchor="middle" font-size="15" fill="var(--grid-text)">{chart.title}</text>
  {/if}
  {#if data.error}
    <text x={W / 2} y={H / 2} text-anchor="middle" font-size="13" fill="var(--color-text-muted)">{data.error}</text>
  {:else if chart.type === 'pie'}
    {#each pie as s}
      <path d={s.d} fill={s.color} stroke="var(--grid-bg)" stroke-width="1" />
      {#if s.big}<text x={s.lx} y={s.ly + 4} text-anchor="middle" font-size="11" fill="#fff">{s.label}</text>{/if}
    {/each}
  {:else}
    <!-- gridlines + value axis -->
    {#each ticks as t}
      {#if chart.type === 'bar'}
        <line x1={vx(t)} x2={vx(t)} y1={plot.y} y2={plot.y + plot.h} stroke="var(--grid-line)" />
        <text x={vx(t)} y={plot.y + plot.h + 16} text-anchor="middle" font-size="11" fill="var(--color-text-muted)">{tickLabel(t, data.format)}</text>
      {:else}
        <line x1={plot.x} x2={plot.x + plot.w} y1={vy(t)} y2={vy(t)} stroke="var(--grid-line)" />
        <text x={plot.x - 6} y={vy(t) + 4} text-anchor="end" font-size="11" fill="var(--color-text-muted)">{tickLabel(t, data.format)}</text>
      {/if}
    {/each}
    <!-- category axis -->
    {#if chart.type === 'scatter'}
      {#each xTicks as t}
        <text x={sx(t)} y={plot.y + plot.h + 16} text-anchor="middle" font-size="11" fill="var(--color-text-muted)">{tickLabel(t)}</text>
      {/each}
    {:else if chart.type === 'bar'}
      {#each data.categories as c, i}
        {#if i % labelEvery === 0}
          <text x={plot.x - 6} y={plot.y + band * (i + 0.5) + 4} text-anchor="end" font-size="11" fill="var(--color-text-muted)">{c.length > 10 ? c.slice(0, 9) + '…' : c}</text>
        {/if}
      {/each}
    {:else}
      {#each data.categories as c, i}
        {#if i % labelEvery === 0}
          <text x={plot.x + band * (i + 0.5)} y={plot.y + plot.h + 16} text-anchor="middle" font-size="11" fill="var(--color-text-muted)">{c.length > 12 ? c.slice(0, 11) + '…' : c}</text>
        {/if}
      {/each}
    {/if}
    <line x1={plot.x} x2={plot.x + plot.w} y1={vy(Math.max(scale.min, Math.min(0, scale.max)))} y2={vy(Math.max(scale.min, Math.min(0, scale.max)))} stroke="var(--grid-header-line)" />

    {#if chart.type === 'column' || chart.type === 'bar'}
      {#each data.series as s, si}
        {#each s.values as v, i}
          {#if v !== null}
            {@const k = data.series.length}
            {@const inner = band * 0.75}
            {@const bw = chart.stacked ? inner : inner / k}
            {@const off = plot.x + band * i + band * 0.125 + (chart.stacked ? 0 : bw * si)}
            {@const base = chart.stacked ? stackBase[si][i] : 0}
            {#if chart.type === 'column'}
              <rect x={off} width={Math.max(1, bw - 1)} y={Math.min(vy(base), vy(base + v))} height={Math.abs(vy(base) - vy(base + v))} fill={colors[si % colors.length]}><title>{s.name}: {data.categories[i]} = {v}</title></rect>
            {:else}
              {@const offY = plot.y + band * i + band * 0.125 + (chart.stacked ? 0 : bw * si)}
              <rect y={offY} height={Math.max(1, bw - 1)} x={Math.min(vx(base), vx(base + v))} width={Math.abs(vx(base) - vx(base + v))} fill={colors[si % colors.length]}><title>{s.name}: {data.categories[i]} = {v}</title></rect>
            {/if}
          {/if}
        {/each}
      {/each}
    {:else if chart.type === 'line'}
      {#each data.series as s, si}
        <path d={linePath(s.values)} fill="none" stroke={colors[si % colors.length]} stroke-width="2" />
        {#if n <= 60}
          {#each s.values as v, i}
            {#if v !== null}<circle cx={plot.x + band * (i + 0.5)} cy={vy(v)} r="2.5" fill={colors[si % colors.length]}><title>{s.name}: {data.categories[i]} = {v}</title></circle>{/if}
          {/each}
        {/if}
      {/each}
    {:else if chart.type === 'area'}
      {#each data.series as s, si}
        <path d={areaPath(s.values, chart.stacked ? stackBase[si] : new Array(n).fill(0))} fill={colors[si % colors.length]} fill-opacity="0.35" stroke={colors[si % colors.length]} stroke-width="1.5" />
      {/each}
    {:else if chart.type === 'scatter'}
      {#each data.series as s, si}
        {#each s.values as v, i}
          {#if v !== null && data.xValues[i] !== null}
            <circle cx={sx(data.xValues[i] ?? 0)} cy={vy(v)} r="3.5" fill={colors[si % colors.length]} fill-opacity="0.8"><title>({data.xValues[i]}, {v})</title></circle>
          {/if}
        {/each}
      {/each}
    {/if}
    {#if chart.xTitle}<text x={plot.x + plot.w / 2} y={H - legendBottom - 4} text-anchor="middle" font-size="12" fill="var(--grid-text)">{chart.xTitle}</text>{/if}
    {#if chart.yTitle}<text transform="translate(12 {plot.y + plot.h / 2}) rotate(-90)" text-anchor="middle" font-size="12" fill="var(--grid-text)">{chart.yTitle}</text>{/if}
  {/if}

  {#if !data.error && chart.legend !== 'none' && legendItems.length}
    {#if chart.legend === 'bottom'}
      {@const totalW = legendItems.reduce((a, l) => a + Math.min(140, l.name.length * 6.5 + 26), 0)}
      {@const startX = Math.max(8, (W - totalW) / 2)}
      {#each legendItems as l, i}
        {@const x = startX + legendItems.slice(0, i).reduce((a, q) => a + Math.min(140, q.name.length * 6.5 + 26), 0)}
        <rect x={x} y={H - 18} width="10" height="10" rx="2" fill={l.color} />
        <text x={x + 14} y={H - 9} font-size="11" fill="var(--grid-text)">{l.name.length > 18 ? l.name.slice(0, 17) + '…' : l.name}</text>
      {/each}
    {:else}
      {#each legendItems.slice(0, Math.floor((H - titleH) / 18)) as l, i}
        <rect x={W - legendRight + 8} y={titleH + 12 + i * 18} width="10" height="10" rx="2" fill={l.color} />
        <text x={W - legendRight + 22} y={titleH + 21 + i * 18} font-size="11" fill="var(--grid-text)">{l.name.length > 16 ? l.name.slice(0, 15) + '…' : l.name}</text>
      {/each}
    {/if}
  {/if}
</svg>
