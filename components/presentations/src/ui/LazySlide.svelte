<script lang="ts">
  import { onMount } from 'svelte';
  import type { ContainerRef, Presentation, Slide } from '../model/types';
  import SlideView from '../render/SlideView.svelte';

  /** Renders a slide preview only while it is (nearly) on screen. */
  let { doc, slide = null, target = null, width, prompts = false }: { doc: Presentation; slide?: Slide | null; target?: ContainerRef | null; width: number; prompts?: boolean } = $props();
  let host: HTMLDivElement;
  let visible = $state(false);

  onMount(() => {
    if (typeof IntersectionObserver === 'undefined') {
      visible = true;
      return;
    }
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) visible = e.isIntersecting;
    }, { rootMargin: '600px 0px' });
    io.observe(host);
    return () => io.disconnect();
  });
</script>

<div bind:this={host} class="lazy" style="width:{width}px;height:{(width * doc.size.h) / doc.size.w}px">
  {#if visible}
    <SlideView {doc} {slide} {target} {width} {prompts} />
  {/if}
</div>

<style>
  .lazy {
    background: #fff;
    overflow: hidden;
  }
</style>
