<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { ed } from '../editor/store.svelte';
  import SlideView from '../render/SlideView.svelte';

  /** Rendered only while printing, so hundreds of slides cost nothing otherwise. */
  let active = $state(false);
  let withNotes = $state(false);
  let includeHidden = $state(false);

  const slides = $derived(active ? ed.doc.slides.filter((s) => includeHidden || !s.hidden) : []);
  const W = $derived(ed.doc.size.w);
  const H = $derived(ed.doc.size.h);
  const pageCss = $derived(
    withNotes ? '@page { size: 8.5in 11in; margin: 0.5in; }' : `@page { size: ${Number(W)}px ${Number(H)}px; margin: 0; }`,
  );

  async function waitForImages() {
    const imgs = [...document.querySelectorAll<HTMLImageElement>('.print-root img')];
    await Promise.all(imgs.map((i) => (i.complete ? null : new Promise((r) => { i.onload = i.onerror = r; }))));
    await document.fonts?.ready;
  }

  onMount(() => {
    const go = async (e: Event) => {
      const d = (e as CustomEvent).detail ?? {};
      withNotes = !!d.notes;
      includeHidden = !!d.includeHidden;
      active = true;
      await tick();
      await waitForImages();
      window.print();
    };
    const after = () => (active = false);
    window.addEventListener('fp-print', go);
    window.addEventListener('afterprint', after);
    return () => {
      window.removeEventListener('fp-print', go);
      window.removeEventListener('afterprint', after);
    };
  });
</script>

<svelte:head>
  {#if active}
    {@html `<style id="fp-page-size">${pageCss}</style>`}
  {/if}
</svelte:head>

{#if active}
  <div class="print-root" aria-hidden="true">
    {#each slides as s, i (s.id)}
      {#if withNotes}
        <div class="print-page notes-page">
          <div class="num">Slide {ed.doc.slides.indexOf(s) + 1}</div>
          <div class="slide-box"><SlideView doc={ed.doc} slide={s} width={720} /></div>
          <div class="notes">{s.notes}</div>
        </div>
      {:else}
        <div class="print-page" style="width:{W}px;height:{H}px">
          <SlideView doc={ed.doc} slide={s} width={W} />
        </div>
      {/if}
    {/each}
  </div>
{/if}

<style>
  .notes-page {
    font-family: Roboto, Arial, sans-serif;
    color: #202124;
  }
  .num {
    font-size: 11px;
    margin-bottom: 6px;
    color: #5f6368;
  }
  .slide-box {
    border: 1px solid #ccc;
    width: 720px;
  }
  .notes {
    white-space: pre-wrap;
    font-size: 13px;
    line-height: 1.5;
    margin-top: 18px;
  }
  @media print {
    .print-page {
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
  }
</style>
