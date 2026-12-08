<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import { ed } from '../editor/store.svelte';
  import { buildSteps } from '../model/animation';
  import type { Cue } from './controller.svelte';
  import ShowStage from './ShowStage.svelte';
  import Icon from '../ui/Icon.svelte';

  let { hosted = false }: {hosted?: boolean} = $props();
  const p = $derived(ed.preview);
  const slide = $derived(p ? ed.doc.slides.find((s) => s.id === p.slideId) : undefined);
  let cue = $state<Cue>({ index: 0, step: 0, from: 0, animate: false, key: 0 });
  let n = 0;
  let timers: ReturnType<typeof setTimeout>[] = [];
  let showSlide = $state(true);

  function clear() {
    timers.forEach(clearTimeout);
    timers = [];
  }

  function play() {
    clear();
    const s = untrack(() => slide);
    const kind = untrack(() => p?.kind);
    if (!s) return;
    const { steps } = buildSteps(s);
    if (kind === 'transition') {
      // Re-mount so the incoming slide animates in from nothing.
      showSlide = false;
      timers.push(setTimeout(() => {
        showSlide = true;
        cue = { index: 0, step: 0, from: 0, animate: true, key: ++n };
      }, 30));
      return;
    }
    cue = { index: 0, step: 0, from: 0, animate: false, key: ++n };
    let t = 400;
    steps.forEach((st, i) => {
      timers.push(setTimeout(() => (cue = { index: 0, step: i + 1, from: i, animate: true, key: ++n }), t));
      t += st.duration + 500;
    });
  }

  $effect(() => {
    void p?.key;
    if (p) untrack(play);
  });
  onDestroy(clear);
  const close = () => {
    clear();
    ed.preview = null;
  };
</script>

{#if p && slide}
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="scrim" class:hosted onpointerdown={(e) => e.target === e.currentTarget && close()} onkeydown={(e) => e.key === 'Escape' && close()}>
    <div class="box" role="dialog" aria-label="Preview" data-testid="preview-overlay">
      <header>
        <span>{p.kind === 'transition' ? 'Transition preview' : 'Animation preview'}</span>
        <span class="spacer"></span>
        <button class="icon-btn light" aria-label="Replay" onclick={play}><Icon name="reset" size={18} /></button>
        <button class="icon-btn light" aria-label="Close preview" onclick={close}><Icon name="close" size={18} /></button>
      </header>
      <div class="stage">
        {#if showSlide}
          <ShowStage doc={ed.doc} slides={[slide]} {cue} width={640} height={(640 * ed.doc.size.h) / ed.doc.size.w} interactive={false} />
        {/if}
      </div>
    </div>
  </div>
{/if}

<style>
  .scrim {
    position: fixed;
    inset: 0;
    background: var(--c-scrim);
    display: grid;
    place-items: center;
    z-index: 1500;
  }
  .scrim.hosted {position:absolute;}
  .box {
    background: #202124;
    border-radius: var(--radius-md);
    overflow: hidden;
    box-shadow: var(--shadow-2);
  }
  header {
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 6px 8px 6px 16px;
    color: #e8eaed;
    font-size: var(--fs-md);
  }
  .spacer {
    flex: 1;
  }
  .icon-btn.light {
    color: #e8eaed;
  }
  .stage {
    background: #000;
    width: 640px;
    max-width: 90vw;
  }
</style>
