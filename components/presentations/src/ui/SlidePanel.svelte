<script lang="ts">
  import { ed } from '../editor/store.svelte';
  import * as A from '../editor/actions';
  import * as C from '../model/commands';
  import { slideContextMenu } from '../editor/menus';
  import LazySlide from './LazySlide.svelte';
  import Icon from './Icon.svelte';

  let list = $state<HTMLDivElement>();
  let panelW = $state(200);
  const thumbW = $derived(Math.max(48, panelW - 52));
  let drag = $state<{ ids: string[]; startY: number; active: boolean; index: number } | null>(null);

  function onDown(e: PointerEvent, id: string) {
    ed.focusArea = 'slides';
    if (e.button === 2) {
      if (!ed.selectedSlideIds.includes(id)) ed.goToSlide(id);
      return;
    }
    if (e.button !== 0) return;
    const extend = e.shiftKey ? 'range' : e.ctrlKey || e.metaKey ? 'toggle' : 'none';
    if (extend !== 'none' || !ed.selectedSlideIds.includes(id)) ed.goToSlide(id, extend);
    else {
      // Clicking inside a multi-selection keeps it so the whole group can be dragged.
      const keep = [...ed.selectedSlideIds];
      ed.goToSlide(id);
      ed.selectedSlideIds = keep;
    }
    drag = { ids: [...ed.selectedSlideIds], startY: e.clientY, active: false, index: -1 };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  }

  function onMove(e: PointerEvent) {
    if (!drag) return;
    if (!drag.active && Math.abs(e.clientY - drag.startY) > 6) drag.active = true;
    if (!drag.active) return;
    const items = [...list!.querySelectorAll<HTMLElement>('[data-slide-index]')];
    let idx = items.length;
    for (const it of items) {
      const r = it.getBoundingClientRect();
      if (e.clientY < r.top + r.height / 2) {
        idx = Number(it.dataset.slideIndex);
        break;
      }
    }
    drag.index = idx;
    const lr = list!.getBoundingClientRect();
    if (e.clientY < lr.top + 30) list!.scrollTop -= 12;
    if (e.clientY > lr.bottom - 30) list!.scrollTop += 12;
  }

  function onUp(e: PointerEvent, id: string) {
    const d = drag;
    drag = null;
    if (!d) return;
    if (!d.active) {
      if (!(e.shiftKey || e.ctrlKey || e.metaKey) && ed.selectedSlideIds.length > 1) ed.goToSlide(id);
      return;
    }
    // index counts positions among all slides; convert to index among non-moving slides
    const before = ed.doc.slides.slice(0, d.index).filter((s) => !d.ids.includes(s.id)).length;
    ed.exec(d.ids.length > 1 ? 'Move slides' : 'Move slide', C.moveSlides(d.ids, before));
  }

  function onKey(e: KeyboardEvent) {
    const i = ed.slideIndex;
    const mod = e.ctrlKey || e.metaKey;
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && mod) {
      e.preventDefault();
      A.moveSelectedSlides(e.key === 'ArrowDown' ? 1 : -1);
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const n = e.key === 'ArrowDown' ? Math.min(ed.doc.slides.length - 1, i + 1) : Math.max(0, i - 1);
      ed.goToSlide(ed.doc.slides[n].id, e.shiftKey ? 'range' : 'none');
      scrollIntoView(n);
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      const n = e.key === 'Home' ? 0 : ed.doc.slides.length - 1;
      ed.goToSlide(ed.doc.slides[n].id);
      scrollIntoView(n);
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      A.deleteSlides();
    } else if (e.key === 'Enter' && !mod) {
      e.preventDefault();
      A.newSlide();
    } else return;
    // Handled here: keep the global shortcut handler from acting twice.
    e.stopPropagation();
  }

  function scrollIntoView(n: number) {
    queueMicrotask(() => list?.querySelector(`[data-slide-index="${n}"]`)?.scrollIntoView({ block: 'nearest' }));
  }

  $effect(() => {
    // Keep the current slide visible when it changes from elsewhere (undo, new slide).
    const idx = ed.slideIndex;
    if (ed.mode === 'slides') scrollIntoView(idx);
  });
</script>

<aside class="filmstrip" bind:clientWidth={panelW} aria-label={ed.mode === 'master' ? 'Master and layouts' : 'Slides'}>
  {#if ed.mode === 'slides'}
    <div
      class="list"
      bind:this={list}
      role="listbox"
      tabindex="0"
      aria-label="Slides"
      aria-multiselectable="true"
      data-testid="slide-list"
      onkeydown={onKey}
      onfocus={() => (ed.focusArea = 'slides')}
    >
      {#each ed.doc.slides as slide, i (slide.id)}
        {#if drag?.active && drag.index === i}<div class="drop-line"></div>{/if}
        <div
          class="item"
          class:current={slide.id === ed.currentSlideId}
          class:selected={ed.selectedSlideIds.includes(slide.id)}
          class:hidden={slide.hidden}
          class:dragging={drag?.active && drag.ids.includes(slide.id)}
          data-slide-index={i}
          data-testid="thumb"
          role="option"
          tabindex="-1"
          aria-selected={ed.selectedSlideIds.includes(slide.id)}
          aria-label="Slide {i + 1}{slide.hidden ? ' (skipped)' : ''}"
          onpointerdown={(e) => onDown(e, slide.id)}
          onpointermove={onMove}
          onpointerup={(e) => onUp(e, slide.id)}
          oncontextmenu={(e) => { e.preventDefault(); ed.focusArea = 'slides'; ed.openMenu(e.clientX, e.clientY, slideContextMenu()); }}
        >
          <div class="num">
            {i + 1}
            {#if slide.hidden}<span title="Skipped in slideshow"><Icon name="eyeOff" size={14} /></span>{/if}
            {#if slide.transition.type !== 'none' || slide.animations.length}<span class="motion" title="Has transition or animation"><Icon name="animate" size={12} /></span>{/if}
          </div>
          <div class="thumb">
            <LazySlide doc={ed.doc} {slide} width={thumbW} />
          </div>
        </div>
      {/each}
      {#if drag?.active && drag.index >= ed.doc.slides.length}<div class="drop-line"></div>{/if}
      <button class="add" onclick={() => A.newSlide()} data-testid="add-slide" title="New slide (Ctrl+M)"><Icon name="plus" size={16} /> New slide</button>
    </div>
  {:else}
    <div class="list" role="listbox" tabindex="0" aria-label="Master and layouts">
      {#each ed.doc.masters as m (m.id)}
        <div class="item" class:current={ed.masterTarget?.kind === 'master' && ed.masterTarget.id === m.id} role="option" tabindex="-1" aria-selected={ed.masterTarget?.id === m.id}
          data-testid="master-thumb"
          onclick={() => A.enterMaster({ kind: 'master', id: m.id })} onkeydown={() => {}}>
          <div class="num">M</div>
          <div class="thumb"><LazySlide doc={ed.doc} target={{ kind: 'master', id: m.id }} width={thumbW} prompts /><div class="cap">{m.name}</div></div>
        </div>
      {/each}
      {#each ed.doc.layouts as l (l.id)}
        {@const used = ed.doc.slides.filter((s) => s.layoutId === l.id).length}
        <div class="item layout" class:current={ed.masterTarget?.kind === 'layout' && ed.masterTarget.id === l.id} role="option" tabindex="-1" aria-selected={ed.masterTarget?.id === l.id}
          data-testid="layout-thumb"
          onclick={() => A.enterMaster({ kind: 'layout', id: l.id })} onkeydown={() => {}}
          oncontextmenu={(e) => { e.preventDefault(); ed.openMenu(e.clientX, e.clientY, [
            { label: 'Duplicate layout', action: () => { A.enterMaster({ kind: 'layout', id: l.id }); A.addLayout(); } },
            { label: 'Rename layout', action: () => (ed.dialog = { kind: 'rename', data: { layoutId: l.id } }) },
            { label: 'Delete layout', action: () => A.deleteLayout(l.id), disabled: ed.doc.layouts.length < 2 },
          ]); }}>
          <div class="num"></div>
          <div class="thumb"><LazySlide doc={ed.doc} target={{ kind: 'layout', id: l.id }} width={thumbW} prompts /><div class="cap">{l.name} · {used} {used === 1 ? 'slide' : 'slides'}</div></div>
        </div>
      {/each}
      <button class="add" onclick={() => A.addLayout()} data-testid="add-layout"><Icon name="plus" size={16} /> New layout</button>
    </div>
  {/if}
</aside>

<style>
  .filmstrip {
    width: var(--w-filmstrip);
    flex: none;
    display: flex;
    flex-direction: column;
    min-height: 0;
    border-right: 1px solid var(--c-border);
    background: var(--c-bg);
  }
  .list {
    flex: 1;
    overflow-y: auto;
    padding: var(--sp-3) var(--sp-3) var(--sp-8) 0;
    outline: none;
  }
  .item {
    display: flex;
    gap: 4px;
    padding: 6px 0;
    cursor: pointer;
    user-select: none;
    touch-action: none;
  }
  .num {
    width: 36px;
    flex: none;
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 2px;
    padding-right: 4px;
    color: var(--c-text-2);
    font-size: var(--fs-sm);
  }
  .motion {
    color: var(--c-text-3);
  }
  .thumb {
    position: relative;
    border: 2px solid transparent;
    border-radius: var(--radius-md);
    overflow: hidden;
    box-shadow: 0 0 0 1px var(--c-border);
    line-height: 0;
  }
  .item.selected .thumb {
    border-color: var(--c-border-strong);
  }
  .item.current .thumb {
    border-color: var(--c-accent);
  }
  .list:focus-visible .item.current .thumb {
    box-shadow: 0 0 0 2px var(--c-accent);
  }
  .item.hidden .thumb {
    opacity: 0.45;
  }
  .item.dragging {
    opacity: 0.4;
  }
  .drop-line {
    height: 3px;
    margin-left: 40px;
    background: var(--c-accent);
    border-radius: 2px;
  }
  .cap {
    line-height: 1.3;
    font-size: var(--fs-xs);
    color: var(--c-text-2);
    padding: 3px 6px;
    background: var(--c-surface);
  }
  .item.layout .num {
    width: 20px;
  }
  .add {
    margin: var(--sp-3) 0 0 40px;
    display: flex;
    gap: var(--sp-2);
    align-items: center;
    background: none;
    border: 1px dashed var(--c-border-strong);
    color: var(--c-text-2);
    border-radius: var(--radius-md);
    padding: var(--sp-3);
    width: calc(100% - 40px);
    cursor: pointer;
    font: inherit;
  }
  @container (max-width: 700px) {
    .add { width: calc(100% - 10px); margin-inline: 5px; justify-content: center; }
  }
  .add:hover {
    background: var(--c-hover);
    color: var(--c-text);
  }
</style>
