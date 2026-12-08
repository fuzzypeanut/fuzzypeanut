<script lang="ts">
  let {
    vertical = false,
    length,
    origin,
    zoom,
    slideLength,
    highlight = null,
    onstartguide,
  }: {
    vertical?: boolean;
    length: number;
    origin: number;
    zoom: number;
    slideLength: number;
    highlight?: [number, number] | null;
    onstartguide: (e: PointerEvent) => void;
  } = $props();

  // Inches: 96 px. Pick a tick step that keeps labels readable.
  const ticks = $derived.by(() => {
    const inch = 96 * zoom;
    // Label every 1, 2, 5 or 10 inches so labels stay at least ~32 px apart.
    const every = [1, 2, 5, 10, 20].find((n) => n * inch >= 32) ?? 50;
    const sub = every > 1 ? 1 : inch >= 160 ? 8 : inch >= 70 ? 4 : inch >= 24 ? 2 : 1;
    const out: { pos: number; major: boolean; label?: string; half?: boolean }[] = [];
    const startIn = Math.floor(-origin / inch) - 1;
    const endIn = Math.ceil((length - origin) / inch) + 1;
    for (let i = startIn; i <= endIn; i++) {
      for (let s = 0; s < sub; s++) {
        const pos = origin + i * inch + (s * inch) / sub;
        if (pos < 0 || pos > length) continue;
        const labelled = s === 0 && i % every === 0;
        out.push({ pos, major: labelled, label: labelled ? String(i) : undefined, half: sub >= 4 && s === sub / 2 });
      }
    }
    return out;
  });
</script>

<div
  class="ruler"
  class:vertical
  role="presentation"
  title="Drag onto the slide to add a guide"
  onpointerdown={(e) => onstartguide(e)}
>
  <svg width={vertical ? 20 : length} height={vertical ? length : 20} aria-hidden="true">
    <rect
      x={vertical ? 0 : origin}
      y={vertical ? origin : 0}
      width={vertical ? 20 : slideLength * zoom}
      height={vertical ? slideLength * zoom : 20}
      class="page"
    />
    {#if highlight}
      <rect
        x={vertical ? 0 : origin + highlight[0] * zoom}
        y={vertical ? origin + highlight[0] * zoom : 0}
        width={vertical ? 20 : (highlight[1] - highlight[0]) * zoom}
        height={vertical ? (highlight[1] - highlight[0]) * zoom : 20}
        class="hl"
      />
    {/if}
    {#each ticks as t}
      {#if vertical}
        <line x1={t.major ? 8 : t.half ? 12 : 15} x2="20" y1={t.pos} y2={t.pos} />
        {#if t.label && t.label !== '0'}<text x="3" y={t.pos + 3} font-size="9" transform="rotate(-90 6 {t.pos})" text-anchor="middle">{t.label}</text>{/if}
      {:else}
        <line y1={t.major ? 8 : t.half ? 12 : 15} y2="20" x1={t.pos} x2={t.pos} />
        {#if t.label && t.label !== '0'}<text x={t.pos + 3} y="9" font-size="9">{t.label}</text>{/if}
      {/if}
    {/each}
  </svg>
</div>

<style>
  .ruler {
    position: absolute;
    left: var(--ruler);
    top: 0;
    right: 0;
    height: var(--ruler);
    background: var(--c-surface-2);
    border-bottom: 1px solid var(--c-border);
    overflow: hidden;
    cursor: s-resize;
    z-index: 3;
    user-select: none;
  }
  .ruler.vertical {
    left: 0;
    top: var(--ruler);
    bottom: 0;
    right: auto;
    width: var(--ruler);
    height: auto;
    border-bottom: none;
    border-right: 1px solid var(--c-border);
    cursor: e-resize;
  }
  svg {
    display: block;
  }
  .page {
    fill: var(--c-ruler);
  }
  .hl {
    fill: var(--c-active);
  }
  line {
    stroke: var(--c-ruler-text);
    stroke-width: 1;
    shape-rendering: crispEdges;
  }
  text {
    fill: var(--c-ruler-text);
    font-family: var(--font-ui);
  }
</style>
