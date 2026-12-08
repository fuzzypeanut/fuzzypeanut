<script lang="ts">
  import { tick, untrack } from 'svelte';
  import type { Presentation, Slide } from '../model/types';
  import { hiddenAfter } from '../model/animation';
  import SlideView from '../render/SlideView.svelte';
  import type { Cue } from './controller.svelte';
  import { cancelAll, finishAll, playStep, playTransition } from './player';

  let {
    doc,
    slides,
    cue,
    width,
    height,
    interactive = true,
    onlink,
  }: {
    doc: Presentation;
    slides: Slide[];
    cue: Cue;
    width: number;
    height: number;
    interactive?: boolean;
    onlink?: (url: string) => void;
  } = $props();

  const slideW = $derived(Math.min(width, (height * doc.size.w) / doc.size.h));
  const slideH = $derived((slideW * doc.size.h) / doc.size.w);

  let shown = $state<Slide | null>(null);
  let outgoing = $state<Slide | null>(null);
  let hidden = $state<Set<string>>(new Set());
  let curEl = $state<HTMLDivElement>();
  let outEl = $state<HTMLDivElement>();
  let running: Animation[] = [];
  let token = 0;
  let shownIndex = -1;
  let shownStep = 0;

  $effect(() => {
    const c = cue;
    void c.key;
    untrack(() => apply(c));
  });

  // Keep the displayed slide in sync with live edits (e.g. presenter editing notes in another tab).
  $effect(() => {
    const s = slides[cue.index];
    untrack(() => {
      if (s && shown && s.id === shown.id && s !== shown) shown = s;
    });
  });

  async function apply(c: Cue) {
    const my = ++token;
    finishAll(running);
    cancelAll(running);
    running = [];
    const slide = slides[c.index];
    if (!slide) return;
    if (c.index !== shownIndex || slide.id !== shown?.id) {
      const prev = shown;
      const from = c.animate ? c.from : c.step;
      shown = slide;
      shownIndex = c.index;
      hidden = hiddenAfter(slide, from);
      shownStep = from;
      outgoing = c.animate && slide.transition.type !== 'none' ? prev : null;
      await tick();
      if (my !== token) return;
      if (c.animate && slide.transition.type !== 'none' && curEl) {
        const t = playTransition(curEl, outgoing ? outEl ?? null : null, slide.transition);
        running = t.animations;
        await t.done;
        if (my !== token) return;
        cancelAll(running);
        running = [];
        outgoing = null;
      }
      await playSteps(slide, from, c.step, my);
      return;
    }
    if (c.animate && c.step > shownStep) await playSteps(slide, shownStep, c.step, my);
    else {
      hidden = hiddenAfter(slide, c.step);
      shownStep = c.step;
    }
  }

  async function playSteps(slide: Slide, from: number, to: number, my: number) {
    for (let s = from; s < to; s++) {
      if (!curEl || my !== token) return;
      hidden = hiddenAfter(slide, s);
      await tick();
      const p = playStep(curEl, slide, s);
      running = p.animations;
      await p.done;
      if (my !== token) return;
      hidden = hiddenAfter(slide, s + 1);
      shownStep = s + 1;
      await tick();
      cancelAll(running);
      running = [];
    }
    if (my === token) {
      hidden = hiddenAfter(slide, to);
      shownStep = to;
    }
  }

  function onclick(e: MouseEvent) {
    if (!interactive) return;
    const t = e.target as HTMLElement;
    const run = t.closest<HTMLElement>('[data-link]');
    const elNode = t.closest<HTMLElement>('[data-eid]');
    const url = run?.dataset.link ?? (elNode ? shown?.elements.find((x) => x.id === elNode.dataset.eid)?.link : null);
    if (url) {
      e.stopPropagation();
      onlink?.(url);
    }
  }
</script>

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div class="stage" style="width:{width}px;height:{height}px" {onclick}>
  <div class="frame" style="width:{slideW}px;height:{slideH}px">
    {#if outgoing}
      <div class="layer" bind:this={outEl}>
        <SlideView {doc} slide={outgoing} width={slideW} />
      </div>
    {/if}
    {#if shown}
      {#key shown.id}
        <div class="layer" bind:this={curEl} data-testid="show-slide" data-slide-id={shown.id}>
          <SlideView {doc} slide={shown} width={slideW} hiddenIds={hidden} />
        </div>
      {/key}
    {/if}
  </div>
</div>

<style>
  .stage {
    display: grid;
    place-items: center;
    overflow: hidden;
  }
  .frame {
    position: relative;
    overflow: hidden;
    background: #000;
  }
  .layer {
    position: absolute;
    inset: 0;
  }
  .stage :global(.fp-link),
  .stage :global([data-link]) {
    cursor: pointer;
  }
</style>
