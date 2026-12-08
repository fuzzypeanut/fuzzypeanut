<script lang="ts">
  import { measurementUnits, type PageGeometry, type PageSetup, validateMargins } from '../model/page';
  import { PX_PER_PT, round } from '../model/units';
  import { setPageSetup, setParagraphAttrs } from '../engine/commands';
  import type { AppState } from '../state/app.svelte';

  interface Props {
    app: AppState;
    geometry: PageGeometry;
    zoom: number;
    offset: number;
  }
  let { app, geometry: g, zoom, offset }: Props = $props();

  const page = $derived(app.ed?.doc.attrs.page as PageSetup | undefined);
  const units = $derived(page ? measurementUnits(page) : 'in');
  const unitPx = $derived(units === 'in' ? 96 : 96 / 2.54);
  const minor = $derived(units === 'in' ? 8 : 4);
  const para = $derived(app.ed?.selection.$from.parent.attrs ?? { indent: 0, firstIndent: 0, rightIndent: 0 });

  type DragKind = 'marginLeft' | 'marginRight' | 'indent' | 'first' | 'right';
  let drag = $state<{ kind: DragKind; value: number } | null>(null);

  const indentPx = $derived(drag?.kind === 'indent' ? drag.value : (para.indent || 0) * PX_PER_PT);
  const baseFirst = $derived(((para.indent || 0) + (para.firstIndent || 0)) * PX_PER_PT);
  const firstPx = $derived(drag?.kind === 'first' ? drag.value : baseFirst);
  const rightPx = $derived(drag?.kind === 'right' ? drag.value : (para.rightIndent || 0) * PX_PER_PT);
  const mLeft = $derived(drag?.kind === 'marginLeft' ? drag.value : g.marginLeft);
  const mRight = $derived(drag?.kind === 'marginRight' ? drag.value : g.marginRight);

  const ticks = $derived.by(() => {
    const out: { x: number; h: number; label?: string }[] = [];
    const step = unitPx / minor;
    const start = -Math.floor(mLeft / step);
    const end = Math.floor((g.width - mLeft) / step);
    for (let i = start; i <= end; i++) {
      const x = mLeft + i * step;
      if (i % minor === 0) out.push({ x, h: i === 0 ? 0 : 6, label: i === 0 ? undefined : String(Math.abs(i / minor)) });
      else out.push({ x, h: i % (minor / 2) === 0 ? 5 : 3 });
    }
    return out;
  });

  const snap = (px: number) => {
    const step = unitPx / minor;
    return Math.round(px / step) * step;
  };

  function start(kind: DragKind, e: PointerEvent) {
    if (app.readOnly || e.button !== 0) return;
    e.preventDefault();
    const target = e.currentTarget as HTMLElement;
    target.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const initial = { marginLeft: mLeft, marginRight: mRight, indent: indentPx, first: firstPx, right: rightPx }[kind];
    drag = { kind, value: initial };
    const firstAbs = firstPx;
    const move = (ev: PointerEvent) => {
      const dx = (ev.clientX - startX) / zoom;
      const dir = kind === 'marginRight' || kind === 'right' ? -1 : 1;
      let v = snap(initial + dir * dx);
      if (kind === 'marginLeft' || kind === 'marginRight') v = Math.max(0, Math.min(v, g.width - (kind === 'marginLeft' ? mRight : mLeft) - 96));
      else if (kind === 'indent' || kind === 'first') v = Math.max(0, Math.min(v, g.width - mLeft - mRight - rightPx - 24));
      else v = Math.max(0, Math.min(v, g.width - mLeft - mRight - indentPx - 24));
      drag = { kind, value: v };
    };
    const up = () => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', up);
      target.removeEventListener('pointercancel', up);
      const d = drag;
      drag = null;
      if (!d || !page) return;
      const pt = round(d.value / PX_PER_PT, 1);
      if (d.kind === 'marginLeft' || d.kind === 'marginRight') {
        const next: PageSetup = { ...page, margins: { ...page.margins, [d.kind === 'marginLeft' ? 'left' : 'right']: pt } };
        if (!validateMargins(next)) app.run(setPageSetup(next));
      } else if (d.kind === 'indent') {
        app.run(setParagraphAttrs({ indent: pt, firstIndent: round((firstAbs - d.value) / PX_PER_PT, 1) }));
      } else if (d.kind === 'first') {
        app.run(setParagraphAttrs((a) => ({ firstIndent: round(pt - (a.indent || 0), 1) })));
      } else app.run(setParagraphAttrs({ rightIndent: pt }));
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', up);
    target.addEventListener('pointercancel', up);
  }

  const fmt = (px: number) => (units === 'in' ? `${round(px / 96, 2)}"` : `${round(px / unitPx, 2)} cm`);
</script>

<div class="fp-ruler" aria-label="Ruler">
  <div class="strip" style:left="{offset}px" style:width="{g.width * zoom}px">
    <div class="margin" style:width="{mLeft * zoom}px"></div>
    <div class="margin right" style:width="{mRight * zoom}px"></div>
    <svg class="ticks" width={g.width * zoom} height="22" aria-hidden="true">
      {#each ticks as t, i (i)}
        {#if t.label}
          <text x={t.x * zoom} y="15" text-anchor="middle">{t.label}</text>
        {:else if t.h}
          <line x1={t.x * zoom} x2={t.x * zoom} y1={11 - t.h / 2} y2={11 + t.h / 2} />
        {/if}
      {/each}
    </svg>
    <!-- Margin handles -->
    <button type="button" class="mh" style:left="{mLeft * zoom - 4}px" title="Left margin {fmt(mLeft)}" aria-label="Left margin" onpointerdown={(e) => start('marginLeft', e)}></button>
    <button type="button" class="mh" style:left="{(g.width - mRight) * zoom - 4}px" title="Right margin {fmt(mRight)}" aria-label="Right margin" onpointerdown={(e) => start('marginRight', e)}></button>
    <!-- Indent markers -->
    <button type="button" class="mk first" style:left="{(mLeft + firstPx) * zoom}px" title="First line indent {fmt(firstPx)}" aria-label="First line indent" onpointerdown={(e) => start('first', e)}></button>
    <button type="button" class="mk left" style:left="{(mLeft + indentPx) * zoom}px" title="Left indent {fmt(indentPx)}" aria-label="Left indent" onpointerdown={(e) => start('indent', e)}></button>
    <button type="button" class="mk left" style:left="{(g.width - mRight - rightPx) * zoom}px" title="Right indent {fmt(rightPx)}" aria-label="Right indent" onpointerdown={(e) => start('right', e)}></button>
    {#if drag}
      {@const x = drag.kind === 'marginLeft' ? mLeft : drag.kind === 'marginRight' ? g.width - mRight : drag.kind === 'indent' ? mLeft + indentPx : drag.kind === 'first' ? mLeft + firstPx : g.width - mRight - rightPx}
      <div class="tip" style:left="{x * zoom}px">{fmt(drag.value)}</div>
    {/if}
  </div>
</div>

<style>
  .fp-ruler {
    position: relative;
    height: var(--fp-ruler-h);
    flex: none;
    background: var(--fp-bg);
    border-bottom: 1px solid var(--fp-border);
    overflow: hidden;
    user-select: none;
  }
  .strip {
    position: absolute;
    top: 0;
    height: 100%;
    background: var(--fp-ruler-bg);
  }
  .margin {
    position: absolute;
    top: 0;
    left: 0;
    height: 100%;
    background: var(--fp-ruler-margin);
  }
  .margin.right {
    left: auto;
    right: 0;
  }
  .ticks {
    position: absolute;
    left: 0;
    top: 0;
  }
  .ticks line {
    stroke: var(--fp-text-faint);
    stroke-width: 1;
  }
  .ticks text {
    font-size: 10px;
    fill: var(--fp-text-muted);
    font-family: var(--fp-font-ui);
  }
  .mh {
    position: absolute;
    top: 0;
    width: 8px;
    height: 100%;
    padding: 0;
    border: none;
    background: transparent;
    cursor: ew-resize;
  }
  .mh:hover {
    background: var(--fp-active);
  }
  .mk {
    position: absolute;
    padding: 0;
    border: none;
    background: var(--fp-accent);
    cursor: ew-resize;
    z-index: 2;
  }
  .mk.first {
    top: 1px;
    width: 12px;
    height: 5px;
    margin-left: -6px;
    border-radius: 1px;
  }
  .mk.left {
    bottom: 0;
    width: 12px;
    height: 8px;
    margin-left: -6px;
    clip-path: polygon(0 0, 100% 0, 50% 100%);
    transform: translateY(-1px);
  }
  .tip {
    position: absolute;
    top: 0;
    transform: translate(-50%, 0);
    background: #303134;
    color: #fff;
    font-size: 11px;
    padding: 2px 6px;
    border-radius: 3px;
    pointer-events: none;
    white-space: nowrap;
    z-index: 3;
  }
</style>
