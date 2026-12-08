<script lang="ts">
  import { isEmbeddedRaster } from '../model/util';

  import type { Background, ContainerRef, Paragraph, Presentation, Slide, SlideElement } from '../model/types';
  import { resolveColor } from '../model/util';
  import ElementView from './ElementView.svelte';
  import type { EditingState } from './types';

  let {
    doc,
    slide = null,
    target = null,
    width,
    editing = null,
    prompts = false,
    hiddenIds = null,
    bleed = false,
    onready,
    oninput,
  }: {
    doc: Presentation;
    /** The slide to render. */
    slide?: Slide | null;
    /** Render a layout or master instead of a slide (master view). */
    target?: ContainerRef | null;
    /** Display width in CSS px; the slide is scaled to fit. */
    width: number;
    editing?: EditingState | null;
    prompts?: boolean;
    hiddenIds?: Set<string> | null;
    bleed?: boolean;
    onready?: (root: HTMLElement) => void;
    oninput?: (p: Paragraph[]) => void;
  } = $props();

  const scale = $derived(width / doc.size.w);
  const layout = $derived.by(() => {
    if (slide) return doc.layouts.find((l) => l.id === slide.layoutId) ?? doc.layouts[0];
    if (target?.kind === 'layout') return doc.layouts.find((l) => l.id === target.id) ?? null;
    return null;
  });
  const master = $derived.by(() => {
    if (target?.kind === 'master') return doc.masters.find((m) => m.id === target.id) ?? doc.masters[0];
    return doc.masters.find((m) => m.id === layout?.masterId) ?? doc.masters[0];
  });
  const bg: Background = $derived((slide ? slide.background : null) ?? layout?.background ?? master.background);
  const bgStyle = $derived.by(() => {
    let s = `background-color:${resolveColor(bg.color, doc.theme, '#ffffff')};`;
    const img = bg.image ? doc.assets[bg.image] : null;
    if (img && isEmbeddedRaster(img.data)) {
      const size = bg.fit === 'contain' ? 'contain' : bg.fit === 'stretch' ? '100% 100%' : 'cover';
      s += `background-image:url("${img.data}");background-size:${size};background-position:center;background-repeat:no-repeat;`;
    }
    return s;
  });
  /** Decorations from master/layout (placeholders never render behind slides). */
  const decor: SlideElement[] = $derived.by(() => {
    if (target?.kind === 'master') return [];
    const m = master.elements.filter((e) => !e.placeholder);
    if (target?.kind === 'layout') return m;
    return [...m, ...(layout?.elements.filter((e) => !e.placeholder) ?? [])];
  });
  const elements: SlideElement[] = $derived.by(() => {
    if (slide) return slide.elements;
    if (target?.kind === 'layout') return layout?.elements ?? [];
    return master.elements;
  });
</script>

<div class="fp-slide" style="width:{width}px;height:{doc.size.h * scale}px" class:fp-bleed-outer={bleed}>
  <div
    class="fp-slide-inner"
    class:fp-bleed={bleed}
    style="width:{doc.size.w}px;height:{doc.size.h}px;transform:scale({scale});{bgStyle}"
  >
    {#each decor as el (el.id)}
      <div class="fp-decor" style="pointer-events:none">
        <ElementView {el} theme={doc.theme} assets={doc.assets} />
      </div>
    {/each}
    {#each elements as el (el.id)}
      {#if prompts || !(el.placeholder && el.type === 'shape' && el.text.paragraphs.every((p) => p.runs.every((r) => !r.text)))}
        <ElementView
          {el}
          theme={doc.theme}
          assets={doc.assets}
          {editing}
          {prompts}
          hidden={hiddenIds?.has(el.id) ?? false}
          {onready}
          {oninput}
        />
      {/if}
    {/each}
  </div>
</div>
