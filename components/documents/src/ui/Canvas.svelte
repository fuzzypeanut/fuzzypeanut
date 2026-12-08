<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { NodeSelection, TextSelection } from 'prosemirror-state';
  import Ruler from './Ruler.svelte';
  import CommentCard from './panels/CommentCard.svelte';
  import HeaderFooterEditor from './panels/HeaderFooterEditor.svelte';
  import { editorKeymap } from '../commands/registry';
  import { execute } from '../commands/registry';
  import { pageGeometry, fillHeaderFooter, headerFooterFor, type HeaderFooterSetup, type PageSetup } from '../model/page';
  import { docStats } from '../model/stats';
  import { linkRangeAt, removeLink, selectedImage } from '../engine/commands';
  import { pageOfPos } from '../engine/pagination';
  import type { AppState } from '../state/app.svelte';
  import * as I from './icons';

  let { app }: { app: AppState } = $props();

  let scroller: HTMLDivElement | undefined = $state();
  let host: HTMLDivElement | undefined = $state();
  let stackWrap: HTMLDivElement | undefined = $state();
  let scrollerWidth = $state(1000);
  let scrollTick = $state(0);
  let showPageBadge = $state(false);
  let badgeTimer: ReturnType<typeof setTimeout> | undefined;
  let editorFocused = $state(false);

  const GAP = 16;
  const doc = $derived(app.ed?.doc);
  const page = $derived((doc?.attrs.page as PageSetup | undefined) ?? null);
  const hf = $derived((doc?.attrs.headerFooter as HeaderFooterSetup | undefined) ?? null);
  const g = $derived(page ? pageGeometry(page) : pageGeometry({ size: 'letter', orientation: 'portrait', margins: { top: 72, right: 72, bottom: 72, left: 72 }, color: '#fff' }));
  const gap = $derived(app.printing ? 0 : GAP);
  const pageCount = $derived(app.layout.pageCount);
  const stackHeight = $derived(pageCount * g.height + (pageCount - 1) * gap);

  const openThreads = $derived(app.comments.filter((c) => !c.resolved));
  const showComments = $derived(!app.printPreview && (openThreads.length > 0 || !!app.draftComment) && scrollerWidth > 860);
  const commentsW = 300;
  $effect(() => {
    app.inlineComments = !app.printPreview && scrollerWidth > 860;
  });

  const zoom = $derived.by(() => {
    if (app.zoom === 'fit') return Math.max(0.25, Math.min(3, (scrollerWidth - 48 - (showComments ? commentsW : 0)) / g.width));
    // On narrow screens a fixed zoom that doesn't fit falls back to fitting the width.
    const fitW = (scrollerWidth - 32) / g.width;
    return scrollerWidth < 1000 && app.zoom > fitW ? Math.max(0.25, fitW) : (app.zoom as number);
  });
  $effect(() => {
    app.effectiveZoom = zoom;
  });

  const dateText = new Date().toLocaleDateString();
  function hfText(i: number, region: 'header' | 'footer') {
    if (!hf) return { left: '', center: '', right: '' };
    const c = headerFooterFor(hf, i, region);
    const ctx = { page: i + (hf.startNumber || 1), pages: pageCount + (hf.startNumber || 1) - 1, title: app.title, date: dateText };
    return { left: fillHeaderFooter(c.left, ctx), center: fillHeaderFooter(c.center, ctx), right: fillHeaderFooter(c.right, ctx) };
  }

  /* ----------------------------------------------------------- editor mount */
  onMount(() => {
    if (!host) return;
    app.attachEditor(host, [editorKeymap(app)], () => {
      layoutTick++;
    });
    const view = app.editor!.view;
    const onFocus = () => (editorFocused = true);
    const onBlur = () => (editorFocused = false);
    const onUp = () => {
      if (app.paintFormat) setTimeout(() => app.applyPaintFormat(), 0);
    };
    view.dom.addEventListener('focus', onFocus);
    view.dom.addEventListener('blur', onBlur);
    view.dom.addEventListener('mouseup', onUp);
    void app.start();
    const ro = new ResizeObserver(() => {
      if (scroller) scrollerWidth = scroller.clientWidth;
    });
    if (scroller) ro.observe(scroller);
    return () => {
      ro.disconnect();
      view.dom.removeEventListener('focus', onFocus);
      view.dom.removeEventListener('blur', onBlur);
      view.dom.removeEventListener('mouseup', onUp);
      app.disconnectCollaboration();
      app.editor?.destroy();
    };
  });

  // Re-evaluate editability when the mode changes.
  $effect(() => {
    void app.readOnly;
    app.editor?.refresh();
  });

  function onScroll() {
    scrollTick++;
    showPageBadge = true;
    clearTimeout(badgeTimer);
    badgeTimer = setTimeout(() => (showPageBadge = false), 1200);
  }

  const visiblePage = $derived.by(() => {
    void scrollTick;
    if (!scroller) return 1;
    const mid = scroller.scrollTop + scroller.clientHeight / 3;
    return Math.min(pageCount, Math.max(1, Math.floor(mid / ((g.height + gap) * zoom)) + 1));
  });

  /** Clicking blank page area places the cursor at the nearest text, like a word processor. */
  function onStackDown(e: MouseEvent) {
    const t = e.target as HTMLElement;
    if (!app.editor || e.button !== 0) return;
    if (t.closest('.fp-editor') || t.closest('.fp-hf-editing') || e.detail > 1) return;
    const view = app.editor.view;
    const r = view.dom.getBoundingClientRect();
    const x = Math.min(Math.max(e.clientX, r.left + 1), r.right - 1);
    const y = Math.min(Math.max(e.clientY, r.top + 1), r.bottom - 2);
    const hit = view.posAtCoords({ left: x, top: y });
    e.preventDefault();
    const pos = hit ? hit.pos : view.state.doc.content.size;
    const sel = TextSelection.near(view.state.doc.resolve(Math.min(pos, view.state.doc.content.size)));
    view.dispatch(view.state.tr.setSelection(sel));
    view.focus();
  }

  /* ------------------------------------------------------------ comments */
  let layoutTick = $state(0);
  let anchors: Record<string, number> = $state({});
  let cardTops: Record<string, number> = $state({});
  let cardEls: Record<string, HTMLElement> = {};

  $effect(() => {
    void app.ed;
    void layoutTick;
    void zoom;
    void openThreads.length;
    void app.draftComment;
    void showComments;
    if (!showComments) return;
    const raf = requestAnimationFrame(() => measureAnchors());
    return () => cancelAnimationFrame(raf);
  });

  function measureAnchors() {
    const ed = app.editor;
    if (!ed || !stackWrap) return;
    const base = stackWrap.getBoundingClientRect().top;
    const next: Record<string, number> = {};
    const ids = openThreads.map((t) => t.id);
    if (app.draftComment) ids.push(app.draftComment.id);
    for (const id of ids) {
      const r = app.commentPosition(id);
      if (!r) continue;
      try {
        next[id] = ed.view.coordsAtPos(r.from, 1).top - base;
      } catch {
        /* position not rendered */
      }
    }
    anchors = next;
    void tick().then(layoutCards);
  }

  function layoutCards() {
    const items = Object.entries(anchors)
      .map(([id, y]) => ({ id, y, h: cardEls[id]?.offsetHeight ?? 80 }))
      .sort((a, b) => a.y - b.y);
    const tops: Record<string, number> = {};
    const active = items.findIndex((i) => i.id === app.activeComment);
    const pivot = active >= 0 ? active : 0;
    if (!items.length) return void (cardTops = tops);
    tops[items[pivot].id] = items[pivot].y;
    for (let i = pivot + 1; i < items.length; i++) {
      const prev = items[i - 1];
      tops[items[i].id] = Math.max(items[i].y, tops[prev.id] + prev.h + 8);
    }
    for (let i = pivot - 1; i >= 0; i--) {
      const nxt = items[i + 1];
      tops[items[i].id] = Math.min(items[i].y, tops[nxt.id] - items[i].h - 8);
    }
    const changed = Object.keys(tops).some((k) => Math.abs((cardTops[k] ?? -1) - tops[k]) > 0.5) || Object.keys(cardTops).length !== Object.keys(tops).length;
    if (changed) cardTops = tops;
  }

  $effect(() => {
    void app.activeComment;
    void tick().then(layoutCards);
  });

  /* ------------------------------------------------------ floating tools */
  const linkInfo = $derived.by(() => {
    void scrollTick;
    void layoutTick;
    const st = app.ed;
    if (!st || !app.editor || !st.selection.empty || !editorFocused) return null;
    const r = linkRangeAt(st, st.selection.from);
    if (!r) return null;
    try {
      const c = app.editor.view.coordsAtPos(r.from);
      return { ...r, x: c.left, y: c.bottom + 6 };
    } catch {
      return null;
    }
  });

  const imageInfo = $derived.by(() => {
    void scrollTick;
    void layoutTick;
    const st = app.ed;
    if (!st || !app.editor || app.readOnly) return null;
    const sel = selectedImage(st);
    if (!sel) return null;
    const dom = app.editor.view.nodeDOM(sel.pos) as HTMLElement | null;
    if (!dom) return null;
    const r = dom.getBoundingClientRect();
    return { x: r.left, y: r.bottom + 8, wrap: sel.node.attrs.wrap as string };
  });

  const stats = $derived.by(() => {
    if (!app.showWordCount || !app.ed) return null;
    const st = app.ed;
    const total = docStats(st.doc);
    const sel = st.selection.empty || st.selection instanceof NodeSelection ? null : docStats(st.doc, st.selection.from, st.selection.to);
    return { total, sel };
  });

  const cursorPage = $derived(app.ed ? pageOfPos(app.layout, app.ed.selection.from) + 1 : 1);

  /* ---------------------------------------------------------------- ruler */
  let rulerOffset = $state(0);
  $effect(() => {
    void scrollTick;
    void zoom;
    void scrollerWidth;
    void showComments;
    void app.showOutline;
    void app.rightPanel;
    if (!stackWrap || !scroller) return;
    rulerOffset = stackWrap.getBoundingClientRect().left - scroller.getBoundingClientRect().left;
  });

  function copyLink(href: string) {
    void navigator.clipboard?.writeText(href).then(
      () => app.toast('Link copied.'),
      () => app.toast('Could not copy the link.', 'error'),
    );
  }
</script>

<div class="cv-col">
  {#if app.showRuler && !app.printPreview}
    <Ruler {app} geometry={g} {zoom} offset={rulerOffset} />
  {/if}
  <div class="fp-canvas fp-scroll" class:is-preview={app.printPreview} bind:this={scroller} onscroll={onScroll}>
    <div class="fp-canvas-inner" style:width="{g.width * zoom + (showComments ? commentsW : 0)}px">
      <div class="fp-stack-wrap" bind:this={stackWrap} style:width="{g.width * zoom}px" style:height="{stackHeight * zoom}px">
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <div
          class="fp-stack"
          class:fp-readonly={app.readOnly}
          style:width="{g.width}px"
          style:height="{stackHeight}px"
          style:transform="scale({zoom})"
          style:--fp-page-color={page?.color ?? '#fff'}
          onmousedown={onStackDown}
        >
          {#each Array(pageCount) as _, i (i)}
            {@const top = i * (g.height + gap)}
            <div class="fp-page" style:top="{top}px" style:width="{g.width}px" style:height="{g.height}px" data-page={i + 1} aria-label="Page {i + 1}">
              {#each ['header', 'footer'] as const as region (region)}
                {@const editingHere = app.headerFooterEdit?.page === i && app.headerFooterEdit.region === region}
                {#if editingHere && hf}
                  <HeaderFooterEditor {app} {region} pageIndex={i} geometry={g} setup={hf} />
                {:else}
                  {@const t = hfText(i, region)}
                  <!-- svelte-ignore a11y_no_static_element_interactions -->
                  <div
                    class="fp-hf-zone"
                    style:top={region === 'header' ? '0' : 'auto'}
                    style:bottom={region === 'footer' ? '0' : 'auto'}
                    style:height="{region === 'header' ? g.marginTop : g.marginBottom}px"
                    title={app.readOnly ? undefined : `Double-click to edit the ${region}`}
                    ondblclick={() => {
                      if (!app.readOnly) app.headerFooterEdit = { page: i, region };
                    }}
                  >
                    <div
                      class="fp-hf"
                      style:left="{g.marginLeft}px"
                      style:right="{g.marginRight}px"
                      style:top={region === 'header' ? `${(hf?.headerMargin ?? 36) * (4 / 3)}px` : 'auto'}
                      style:bottom={region === 'footer' ? `${(hf?.footerMargin ?? 36) * (4 / 3)}px` : 'auto'}
                    >
                      <span>{t.left}</span><span>{t.center}</span><span>{t.right}</span>
                    </div>
                  </div>
                {/if}
              {/each}
            </div>
          {/each}
          <div class="fp-editor-host" bind:this={host} style:top="{g.marginTop}px" style:left="{g.marginLeft}px" style:width="{g.contentWidth}px"></div>
        </div>
      </div>

      {#if showComments}
        <div class="fp-comments-col" style:left="{g.width * zoom + 24}px" style:width="{commentsW - 36}px">
          {#if app.draftComment && anchors[app.draftComment.id] !== undefined}
            <div class="card-pos" style:top="{cardTops[app.draftComment.id] ?? anchors[app.draftComment.id]}px" bind:this={cardEls[app.draftComment.id]}>
              <CommentCard {app} draft />
            </div>
          {/if}
          {#each openThreads as t (t.id)}
            {#if anchors[t.id] !== undefined}
              <div class="card-pos" style:top="{cardTops[t.id] ?? anchors[t.id]}px" bind:this={cardEls[t.id]}>
                <CommentCard {app} thread={t} />
              </div>
            {/if}
          {/each}
        </div>
      {/if}
    </div>
  </div>

  {#if linkInfo}
    <div class="fp-floating bubble" style:left="{linkInfo.x}px" style:top="{linkInfo.y}px" role="dialog" aria-label="Link">
      <I.Globe size={16} />
      <a href={linkInfo.href} target="_blank" rel="noopener noreferrer" title={linkInfo.href}>{linkInfo.href}</a>
      <button type="button" class="fp-icon-btn" title="Copy link" aria-label="Copy link" onmousedown={(e) => e.preventDefault()} onclick={() => copyLink(linkInfo.href)}><I.Copy size={16} /></button>
      {#if !app.readOnly}
        <button type="button" class="fp-icon-btn" title="Edit link" aria-label="Edit link" onmousedown={(e) => e.preventDefault()} onclick={() => (app.dialog = { kind: 'link' })}><I.Pencil size={16} /></button>
        <button type="button" class="fp-icon-btn" title="Remove link" aria-label="Remove link" onmousedown={(e) => e.preventDefault()} onclick={() => app.run(removeLink)}><I.Unlink size={16} /></button>
      {/if}
    </div>
  {/if}

  {#if imageInfo}
    <div class="fp-floating imgbar" style:left="{imageInfo.x}px" style:top="{imageInfo.y}px" role="toolbar" aria-label="Image options">
      {#each [['inline', 'In line'], ['left', 'Wrap left'], ['right', 'Wrap right'], ['block', 'Break text']] as [w, label] (w)}
        <button type="button" class="chip" class:on={imageInfo.wrap === w} onmousedown={(e) => e.preventDefault()} onclick={() => execute(app, `image.wrap.${w}`)}>{label}</button>
      {/each}
      <span class="vsep"></span>
      <button type="button" class="chip" onmousedown={(e) => e.preventDefault()} onclick={() => execute(app, 'image.resetSize')}>Reset size</button>
      <button type="button" class="chip" onmousedown={(e) => e.preventDefault()} onclick={() => execute(app, 'image.alt')}>Alt text</button>
      <button type="button" class="fp-icon-btn" title="Delete image" aria-label="Delete image" onmousedown={(e) => e.preventDefault()} onclick={() => execute(app, 'edit.delete')}><I.Trash2 size={16} /></button>
    </div>
  {/if}

  <div class="fp-floating pagebadge" class:show={showPageBadge && pageCount > 1} aria-hidden="true">{visiblePage} of {pageCount}</div>
  <footer class="fp-statusbar" aria-label="Status bar">
    <span class="sb-item" aria-live="polite">Page {cursorPage} of {pageCount}</span>
    {#if stats}
      <button type="button" class="sb-item sb-btn" onclick={() => execute(app, 'tools.wordCount')} title="Open word count">
        {#if stats.sel}{stats.sel.words.toLocaleString()} of {stats.total.words.toLocaleString()} words{:else}{stats.total.words.toLocaleString()} words{/if}
      </button>
    {:else}
      <button type="button" class="sb-item sb-btn" onclick={() => execute(app, 'tools.showWordCount')} title="Display word count while typing">Show word count</button>
    {/if}
    <span class="sb-grow"></span>
    {#if app.readOnly && !app.printPreview}<span class="sb-item">View only</span>{/if}
    <button type="button" class="fp-icon-btn sb-zoom" title="Zoom out" aria-label="Zoom out" onclick={() => execute(app, 'view.zoomOut')}><I.Minus size={14} /></button>
    <button type="button" class="sb-item sb-btn sb-pct" title="Fit to width" aria-label="Zoom {Math.round(zoom * 100)}%, fit to width" onclick={() => app.setZoom('fit')}>{Math.round(zoom * 100)}%</button>
    <button type="button" class="fp-icon-btn sb-zoom" title="Zoom in" aria-label="Zoom in" onclick={() => execute(app, 'view.zoomIn')}><I.Plus size={14} /></button>
  </footer>
</div>

<style>
  .cv-col {
    position: relative;
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
  }
  .fp-canvas {
    flex: 1;
    overflow: auto;
    background: var(--fp-canvas);
    padding: 16px 16px 48px;
    position: relative;
  }
  .fp-canvas.is-preview {
    background: #5f6368;
  }
  :global([data-theme='dark']) .fp-canvas.is-preview {
    background: #0d0e10;
  }
  .fp-canvas-inner {
    position: relative;
    margin: 0 auto;
  }
  .fp-stack-wrap {
    position: relative;
  }
  .fp-stack {
    position: absolute;
    left: 0;
    top: 0;
    transform-origin: 0 0;
    cursor: text;
  }
  .fp-comments-col {
    position: absolute;
    top: 0;
  }
  .card-pos {
    position: absolute;
    left: 0;
    right: 0;
    transition: top 160ms var(--fp-ease);
  }
  .fp-floating {
    position: fixed;
    z-index: 50;
  }
  .bubble {
    display: flex;
    align-items: center;
    gap: 8px;
    max-width: 420px;
    padding: 6px 8px 6px 12px;
    background: var(--fp-surface);
    border-radius: var(--fp-radius-md);
    box-shadow: var(--fp-shadow-2);
    color: var(--fp-text-muted);
  }
  .bubble a {
    color: var(--fp-accent);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 260px;
  }
  .imgbar {
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 4px;
    background: var(--fp-surface);
    border-radius: var(--fp-radius-md);
    box-shadow: var(--fp-shadow-2);
    flex-wrap: wrap;
    max-width: calc(100vw - 24px);
  }
  .chip {
    border: none;
    background: none;
    height: 28px;
    padding: 0 10px;
    border-radius: var(--fp-radius-sm);
    font-size: var(--fp-text-sm);
    white-space: nowrap;
  }
  .chip:hover {
    background: var(--fp-hover);
  }
  .chip.on {
    background: var(--fp-active);
    color: var(--fp-accent);
  }
  .vsep {
    width: 1px;
    height: 18px;
    background: var(--fp-border);
  }
  .fp-statusbar {
    flex: none;
    display: flex;
    align-items: center;
    gap: 4px;
    height: 28px;
    padding: 0 8px 0 12px;
    background: var(--fp-bg);
    border-top: 1px solid var(--fp-border);
    font-size: var(--fp-text-sm);
    color: var(--fp-text-muted);
  }
  .sb-item {
    white-space: nowrap;
    padding: 0 8px;
  }
  .sb-btn {
    border: none;
    background: none;
    height: 22px;
    border-radius: var(--fp-radius-sm);
    color: inherit;
    font-size: inherit;
  }
  .sb-btn:hover {
    background: var(--fp-hover);
    color: var(--fp-text);
  }
  .sb-grow {
    flex: 1;
  }
  .sb-zoom {
    width: 22px;
    height: 22px;
    color: var(--fp-text-muted);
  }
  .sb-pct {
    min-width: 48px;
  }
  .pagebadge {
    position: absolute;
    right: 28px;
    bottom: 44px;
    padding: 6px 12px;
    border-radius: var(--fp-radius-md);
    background: rgba(32, 33, 36, 0.8);
    color: #fff;
    font-size: var(--fp-text-sm);
    opacity: 0;
    transition: opacity 200ms;
    pointer-events: none;
  }
  .pagebadge.show {
    opacity: 1;
  }
  @media (max-width: 600px) {
    .fp-canvas {
      padding: 8px 8px 48px;
    }
  }
</style>
