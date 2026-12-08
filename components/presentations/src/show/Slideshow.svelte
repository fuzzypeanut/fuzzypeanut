<script lang="ts">
  import { onDestroy, onMount, untrack } from 'svelte';
  import type { Presentation } from '../model/types';
  import { ShowController } from './controller.svelte';
  import ShowStage from './ShowStage.svelte';
  import SlideView from '../render/SlideView.svelte';
  import Icon from '../ui/Icon.svelte';
  import { showMeter } from '../editor/perf';
  import { safeUrl } from '../model/util';

  let {
    doc,
    mode,
    startSlideId,
    onexit,
    follower = false,
  }: {
    doc: Presentation;
    mode: 'show' | 'presenter';
    startSlideId?: string;
    onexit: (lastSlideId?: string) => void;
    /** Audience window driven by a presenter view in another window. */
    follower?: boolean;
  } = $props();

  const ctl = new ShowController(untrack(() => doc), untrack(() => startSlideId));
  $effect(() => {
    const d = doc;
    untrack(() => ctl.setDoc(d));
  });

  let root: HTMLDivElement;
  let vw = $state(window.innerWidth);
  let vh = $state(window.innerHeight);
  let blank = $state<null | 'black' | 'white'>(null);
  let typed = $state('');
  let cursorIdle = $state(false);
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let wasFullscreen = false;

  /* ------------------------------------------------------------ timer */
  let elapsed = $state(0);
  let running = $state(true);
  let lastTick = performance.now();
  let timerId: ReturnType<typeof setInterval> | undefined;
  const clock = $derived(`${Math.floor(elapsed / 3600000) ? Math.floor(elapsed / 3600000) + ':' : ''}${String(Math.floor(elapsed / 60000) % 60).padStart(2, '0')}:${String(Math.floor(elapsed / 1000) % 60).padStart(2, '0')}`);
  let notesSize = $state(18);

  /* ------------------------------------------------- audience window */
  const session = untrack(() => follower ? new URLSearchParams(location.search).get('show') : crypto.randomUUID());
  const channel = session && /^[a-f0-9-]{36}$/.test(session) && typeof BroadcastChannel !== 'undefined'
    ? new BroadcastChannel('fp-presentations-show:' + session) : null;

  function broadcast() {
    channel?.postMessage({ type: 'state', docId: doc.id, index: ctl.cue.index, step: ctl.cue.step, ended: ctl.ended, slideId: ctl.slide?.id });
  }
  $effect(() => {
    void ctl.cue.key;
    void ctl.ended;
    if (!follower) untrack(broadcast);
  });

  if (channel) {
    channel.onmessage = (e) => {
      const m = e.data;
      if (!m || m.docId !== doc.id) return;
      if (follower) {
        if (m.type === 'state') {
          const i = ctl.slides.findIndex((s) => s.id === m.slideId);
          ctl.applyRemote({ index: i >= 0 ? i : m.index, step: m.step, ended: m.ended });
        } else if (m.type === 'end') window.close();
        else if (m.type === 'blank') blank = m.value;
      } else {
        if (m.type === 'hello') broadcast();
        else if (m.type === 'nav') m.dir > 0 ? ctl.forward() : ctl.back();
      }
    };
    if (untrack(() => follower)) channel.postMessage({ type: 'hello', docId: untrack(() => doc.id) });
  }

  function openAudience() {
    const url = new URL(location.href);
    url.search = '';
    url.hash = '';
    url.searchParams.set('mode', 'audience');
    url.searchParams.set('doc', doc.id);
    if (!session) return;
    url.searchParams.set('show', session);
    const audienceWin = window.open('about:blank', 'fp-audience-' + session, 'popup,width=1280,height=720');
    if (audienceWin) {
      audienceWin.opener = null;
      audienceWin.location.replace(url.toString());
    } else alert('The browser blocked the audience window. Allow pop-ups for this site and try again.');
  }

  /* -------------------------------------------------------- navigation */
  function forward() {
    if (blank) return void setBlank(null);
    if (follower) return void channel?.postMessage({ type: 'nav', dir: 1, docId: doc.id });
    if (ctl.ended) return exit();
    ctl.forward();
  }
  function back() {
    if (blank) return void setBlank(null);
    if (follower) return void channel?.postMessage({ type: 'nav', dir: -1, docId: doc.id });
    ctl.back();
  }
  function setBlank(v: null | 'black' | 'white') {
    blank = v;
    if (!follower) channel?.postMessage({ type: 'blank', value: v, docId: doc.id });
  }

  function exit() {
    if (!follower) channel?.postMessage({ type: 'end', docId: doc.id });
    onexit(ctl.slide?.id);
  }

  function onlink(url: string) {
    const m = /^#slide=(\d+)$/i.exec(url);
    if (m) {
      const target = doc.slides[Number(m[1]) - 1];
      const i = target ? ctl.slides.findIndex((s) => s.id === target.id) : -1;
      if (i >= 0) ctl.jump(i);
      return;
    }
    const safe = safeUrl(url);
    if (safe) window.open(safe, '_blank', 'noopener,noreferrer');
  }

  function onkey(e: KeyboardEvent) {
    if ((e.target as HTMLElement).closest('input, textarea')) return;
    const k = e.key;
    if (k === 'Escape') {
      e.preventDefault();
      if (typed) typed = '';
      else exit();
      return;
    }
    if (/^\d$/.test(k)) {
      typed += k;
      return;
    }
    if (k === 'Enter' && typed) {
      const n = Number(typed);
      typed = '';
      const target = doc.slides[n - 1];
      const i = target ? ctl.slides.findIndex((s) => s.id === target.id) : -1;
      if (i >= 0 && !follower) ctl.jump(i);
      return;
    }
    typed = '';
    if (['ArrowRight', 'ArrowDown', 'PageDown', ' ', 'Enter', 'n', 'N'].includes(k)) {
      e.preventDefault();
      forward();
    } else if (['ArrowLeft', 'ArrowUp', 'PageUp', 'Backspace', 'p', 'P'].includes(k)) {
      e.preventDefault();
      back();
    } else if (k === 'Home') {
      e.preventDefault();
      if (!follower) ctl.jump(0);
    } else if (k === 'End') {
      e.preventDefault();
      if (!follower) ctl.go(ctl.slides.length - 1, false, true);
    } else if (k === 'b' || k === 'B' || k === '.') setBlank(blank === 'black' ? null : 'black');
    else if (k === 'w' || k === 'W' || k === ',') setBlank(blank === 'white' ? null : 'white');
    else if ((k === 'f' || k === 'F') && mode === 'show') toggleFullscreen();
  }

  function onstageclick(e: MouseEvent) {
    if (e.button !== 0) return;
    forward();
  }
  function oncontext(e: MouseEvent) {
    e.preventDefault();
    back();
  }
  function onwheel(e: WheelEvent) {
    if (Math.abs(e.deltaY) < 20) return;
    e.deltaY > 0 ? forward() : back();
  }
  function onmove() {
    cursorIdle = false;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => (cursorIdle = true), 2500);
  }

  async function toggleFullscreen() {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await root.requestFullscreen();
    } catch {
      /* not allowed (e.g. not from a user gesture) */
    }
  }
  function onfs() {
    if (document.fullscreenElement) wasFullscreen = true;
    else if (wasFullscreen && mode === 'show' && !follower) exit();
  }

  onMount(() => {
    root.focus();
    if (mode === 'show' || follower) root.requestFullscreen?.().catch(() => {});
    document.addEventListener('fullscreenchange', onfs);
    const resize = () => {
      vw = window.innerWidth;
      vh = window.innerHeight;
    };
    window.addEventListener('resize', resize);
    showMeter.frames = [];
    showMeter.start();
    (globalThis as any).__fpShowFrames = () => [...showMeter.frames];
    lastTick = performance.now();
    timerId = setInterval(() => {
      const now = performance.now();
      if (running) elapsed += now - lastTick;
      lastTick = now;
    }, 250);
    onmove();
    return () => {
      window.removeEventListener('resize', resize);
      document.removeEventListener('fullscreenchange', onfs);
    };
  });
  onDestroy(() => {
    showMeter.stop();
    clearInterval(timerId);
    clearTimeout(idleTimer);
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    channel?.close();
  });

  const counter = $derived(`${ctl.cue.index + 1} / ${ctl.slides.length}`);
  const realNumber = $derived(ctl.slide ? doc.slides.findIndex((s) => s.id === ctl.slide!.id) + 1 : 0);
  const pW = $derived(Math.max(320, vw * 0.58));
  const pH = $derived(Math.max(200, vh - 210));
</script>

<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
<div
  class="show"
  class:presenter={mode === 'presenter'}
  class:idle={cursorIdle && mode === 'show'}
  bind:this={root}
  tabindex="0"
  role="application"
  aria-roledescription="slideshow"
  aria-label="Slideshow, slide {counter}"
  data-testid={mode === 'presenter' ? 'presenter-view' : 'slideshow'}
  onkeydown={onkey}
  onpointermove={onmove}
>
  {#if mode === 'show'}
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
    <div class="audience" onclick={onstageclick} oncontextmenu={oncontext} {onwheel}>
      {#if ctl.slides.length}
        <ShowStage {doc} slides={ctl.slides} cue={ctl.cue} width={vw} height={vh} {onlink} />
      {/if}
      {#if ctl.ended}
        <div class="end" data-testid="show-end">End of slideshow. Click, or press → or Esc, to exit.</div>
      {/if}
      {#if blank}<div class="blank {blank}"></div>{/if}
    </div>
    {#if !follower}
      <div class="hud" role="toolbar" aria-label="Slideshow controls">
        <button aria-label="Previous" onclick={back}><Icon name="prev" size={18} /></button>
        <span data-testid="show-counter">{counter}</span>
        <button aria-label="Next" data-testid="show-next" onclick={forward}><Icon name="next" size={18} /></button>
        <button aria-label="Full screen" onclick={toggleFullscreen}><Icon name="present" size={18} /></button>
        <button aria-label="Exit slideshow" data-testid="show-exit" onclick={exit}><Icon name="exit" size={18} /></button>
      </div>
    {/if}
    {#if typed}<div class="typed">Go to slide {typed}</div>{/if}
  {:else}
    <header class="pbar">
      <div class="timer" data-testid="presenter-timer">
        <Icon name="timer" size={18} />
        <span class="clock">{clock}</span>
        <button class="pbtn" aria-label={running ? 'Pause timer' : 'Resume timer'} data-testid="timer-toggle" onclick={() => (running = !running)}><Icon name={running ? 'pause' : 'play'} size={16} /></button>
        <button class="pbtn" aria-label="Reset timer" data-testid="timer-reset" onclick={() => (elapsed = 0)}><Icon name="reset" size={16} /></button>
      </div>
      <span class="pcount" data-testid="show-counter">Slide {realNumber} of {doc.slides.length}{ctl.remainingSteps > 0 ? ` · ${ctl.remainingSteps} build step${ctl.remainingSteps > 1 ? 's' : ''} left` : ''}</span>
      <span class="spacer"></span>
      <button class="pbtn wide" onclick={openAudience} data-testid="open-audience">Open audience window</button>
      <button class="pbtn wide" onclick={() => setBlank(blank === 'black' ? null : 'black')}>{blank === 'black' ? 'Unblank' : 'Black screen'}</button>
      <button class="pbtn wide" data-testid="show-exit" onclick={exit}><Icon name="exit" size={16} /> End</button>
    </header>
    <div class="pmain">
      <div class="pcur">
        <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
        <div class="pstage" onclick={onstageclick} oncontextmenu={oncontext}>
          {#if ctl.slides.length}
            <ShowStage {doc} slides={ctl.slides} cue={ctl.cue} width={pW} height={pH} {onlink} />
          {/if}
          {#if ctl.ended}<div class="end">End of slideshow</div>{/if}
          {#if blank}<div class="blank {blank} dim"></div>{/if}
        </div>
        <div class="pnav">
          <button class="pbtn wide" onclick={back} data-testid="presenter-prev"><Icon name="prev" size={16} /> Previous</button>
          <button class="pbtn wide primary" onclick={forward} data-testid="presenter-next">Next <Icon name="next" size={16} /></button>
        </div>
      </div>
      <div class="pside">
        <div class="pnext">
          <h3>Next</h3>
          {#if ctl.remainingSteps > 0 && ctl.slide}
            <p class="hint">Next click plays an animation on this slide.</p>
          {/if}
          {#if ctl.next}
            <div class="nextthumb" data-testid="presenter-next-preview"><SlideView {doc} slide={ctl.next} width={Math.min(360, vw * 0.36)} /></div>
          {:else}
            <div class="nextend">End of presentation</div>
          {/if}
        </div>
        <div class="pnotes">
          <div class="nhead">
            <h3>Speaker notes</h3>
            <span class="spacer"></span>
            <button class="pbtn" aria-label="Smaller notes text" onclick={() => (notesSize = Math.max(10, notesSize - 2))}>A−</button>
            <button class="pbtn" aria-label="Larger notes text" onclick={() => (notesSize = Math.min(48, notesSize + 2))}>A+</button>
          </div>
          <div class="ntext" style="font-size:{notesSize}px" data-testid="presenter-notes">{ctl.slide?.notes || 'No speaker notes for this slide.'}</div>
        </div>
      </div>
    </div>
    <div class="pstrip" aria-label="All slides">
      {#each ctl.slides as s, i (s.id)}
        <button class="pthumb" class:current={i === ctl.cue.index} aria-label="Go to slide {doc.slides.indexOf(s) + 1}" onclick={() => ctl.jump(i)}>
          <SlideView {doc} slide={s} width={96} />
        </button>
      {/each}
    </div>
  {/if}
</div>

<style>
  .show {
    position: fixed;
    inset: 0;
    background: #000;
    z-index: 2000;
    outline: none;
    color: #e8eaed;
    font-family: var(--font-ui);
  }
  .show.idle {
    cursor: none;
  }
  .audience {
    position: absolute;
    inset: 0;
  }
  .end {
    position: absolute;
    inset: 0;
    background: #000;
    color: #bdc1c6;
    display: grid;
    place-items: center;
    font-size: 18px;
  }
  .blank {
    position: absolute;
    inset: 0;
  }
  .blank.black {
    background: #000;
  }
  .blank.white {
    background: #fff;
  }
  .blank.dim {
    opacity: 0.85;
  }
  .hud {
    position: absolute;
    left: 16px;
    bottom: 16px;
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 4px 8px;
    background: rgba(32, 33, 36, 0.85);
    border-radius: 6px;
    font-size: 13px;
    opacity: 0;
    transition: opacity 0.2s;
  }
  .show:not(.idle) .hud,
  .hud:focus-within {
    opacity: 1;
  }
  .hud button {
    display: grid;
    place-items: center;
    width: 30px;
    height: 30px;
    border: 0;
    border-radius: 4px;
    background: transparent;
    color: #fff;
    cursor: pointer;
  }
  .hud button:hover {
    background: rgba(255, 255, 255, 0.15);
  }
  .typed {
    position: absolute;
    top: 16px;
    right: 16px;
    background: rgba(32, 33, 36, 0.9);
    padding: 6px 12px;
    border-radius: 4px;
  }

  /* presenter */
  .presenter {
    background: #202124;
    display: flex;
    flex-direction: column;
  }
  .pbar {
    display: flex;
    align-items: center;
    gap: 16px;
    padding: 8px 16px;
    background: #2d2e30;
    border-bottom: 1px solid #3c4043;
  }
  .timer {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .clock {
    font-size: 22px;
    font-variant-numeric: tabular-nums;
    min-width: 72px;
  }
  .pcount {
    font-size: 14px;
    color: #bdc1c6;
  }
  .spacer {
    flex: 1;
  }
  .pbtn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 4px;
    min-width: 30px;
    height: 30px;
    border: 1px solid #5f6368;
    border-radius: 4px;
    background: transparent;
    color: #e8eaed;
    cursor: pointer;
    font: inherit;
    font-size: 13px;
  }
  .pbtn.wide {
    padding: 0 12px;
  }
  .pbtn.primary {
    background: #8ab4f8;
    border-color: #8ab4f8;
    color: #202124;
  }
  .pbtn:hover {
    border-color: #9aa0a6;
  }
  .pmain {
    flex: 1;
    display: flex;
    gap: 16px;
    padding: 16px;
    min-height: 0;
  }
  .pcur {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .pstage {
    position: relative;
    background: #000;
    cursor: pointer;
  }
  .pnav {
    display: flex;
    justify-content: center;
    gap: 10px;
  }
  .pside {
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 16px;
    min-width: 0;
  }
  h3 {
    margin: 0 0 6px;
    font-size: 13px;
    font-weight: 500;
    color: #9aa0a6;
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }
  .hint {
    margin: 0 0 6px;
    font-size: 12px;
    color: #fdd663;
  }
  .nextthumb {
    display: inline-block;
    border: 1px solid #3c4043;
  }
  .nextend {
    padding: 24px;
    border: 1px dashed #5f6368;
    color: #9aa0a6;
    text-align: center;
  }
  .pnotes {
    flex: 1;
    display: flex;
    flex-direction: column;
    min-height: 0;
  }
  .nhead {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .ntext {
    flex: 1;
    overflow: auto;
    white-space: pre-wrap;
    line-height: 1.5;
    background: #2d2e30;
    border-radius: 6px;
    padding: 12px 16px;
  }
  .pstrip {
    display: flex;
    gap: 8px;
    padding: 8px 16px 12px;
    overflow-x: auto;
    border-top: 1px solid #3c4043;
    flex: none;
  }
  .pthumb {
    flex: none;
    padding: 0;
    border: 2px solid transparent;
    border-radius: 3px;
    background: none;
    cursor: pointer;
  }
  .pthumb.current {
    border-color: #8ab4f8;
  }
</style>
