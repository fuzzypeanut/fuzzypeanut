<script lang="ts">
  import type { Component } from 'svelte';
  import * as I from './icons';
  import MenuList from './controls/MenuList.svelte';
  import Popover from './controls/Popover.svelte';
  import ColorPicker from './controls/ColorPicker.svelte';
  import TableGrid from './controls/TableGrid.svelte';
  import { execute, getCommand, shortcutOf, isEnabled } from '../commands/registry';
  import type { MenuItem } from '../commands/menus';
  import * as C from '../engine/commands';
  import { FONTS, FONT_SIZES, PARAGRAPH_STYLES, BULLET_STYLES, NUMBER_STYLES, DEFAULT_FONT, fontStack, styleDef } from '../model/styles';
  import { schema } from '../model/schema';
  import type { AppState } from '../state/app.svelte';

  let { app }: { app: AppState } = $props();

  type PopKind = 'zoom' | 'style' | 'font' | 'size' | 'color' | 'highlight' | 'image' | 'table' | 'align' | 'spacing' | 'bullets' | 'numbers' | 'mode';
  let pop: PopKind | null = $state(null);
  let anchor: HTMLElement | null = $state(null);

  function toggle(kind: PopKind, e: MouseEvent) {
    e.preventDefault();
    if (pop === kind) {
      pop = null;
      return;
    }
    anchor = e.currentTarget as HTMLElement;
    pop = kind;
  }
  const close = () => (pop = null);

  const ed = $derived(app.ed);
  const ro = $derived(app.readOnly);
  const styleId = $derived(ed ? C.paragraphAttr(ed, 'style') : 'normal');
  const styleLabel = $derived(styleId === undefined ? '' : styleDef(styleId).label);
  const fontName = $derived.by(() => {
    if (!ed) return DEFAULT_FONT;
    const v = C.markAttr(ed, schema.marks.fontFamily, 'family');
    return v === undefined ? '' : ((v as string | null) ?? DEFAULT_FONT);
  });
  const fontSize = $derived(ed ? C.currentFontSize(ed) : 11);
  const textColor = $derived(ed ? (C.markAttr(ed, schema.marks.color, 'color') as string | null | undefined) : null);
  const highlight = $derived(ed ? (C.markAttr(ed, schema.marks.highlight, 'color') as string | null | undefined) : null);
  const align = $derived(ed ? (C.paragraphAttr(ed, 'align') ?? 'left') : 'left');
  const zoomLabel = $derived(app.zoom === 'fit' ? 'Fit' : `${Math.round((app.zoom as number) * 100)}%`);

  let sizeDraft: string | null = $state(null);
  const sizeValue = $derived(sizeDraft ?? (fontSize === undefined ? '' : String(fontSize)));

  function applySize() {
    const n = parseFloat(sizeDraft ?? '');
    sizeDraft = null;
    pop = null;
    if (Number.isFinite(n) && n > 0) app.run(C.setFontSize(n));
    else app.editor?.focus();
  }

  const active = (id: string) => {
    void ed;
    const c = getCommand(id);
    return c.checked ? c.checked(app) : false;
  };
  const enabled = (id: string) => {
    void ed;
    void app.mode;
    return isEnabled(app, id);
  };
  const tip = (id: string) => {
    const c = getCommand(id);
    const k = shortcutOf(c);
    return k ? `${c.label} (${k})` : c.label;
  };

  const zoomItems: MenuItem[] = [{ cmd: 'view.zoom.fit' }, '-', ...[50, 75, 90, 100, 125, 150, 200].map((z) => ({ cmd: `view.zoom.${z}` }))];
  const spacingItems: MenuItem[] = [
    { cmd: 'format.lineHeight.1' },
    { cmd: 'format.lineHeight.1.15' },
    { cmd: 'format.lineHeight.1.5' },
    { cmd: 'format.lineHeight.2' },
    '-',
    { cmd: 'format.spaceBefore' },
    { cmd: 'format.spaceAfter' },
  ];
  const imageItems: MenuItem[] = [{ cmd: 'insert.imageUpload' }];
  const modeItems: MenuItem[] = [{ cmd: 'view.editing' }, { cmd: 'view.suggesting' }, { cmd: 'view.viewing' }];
  const bulletItems: MenuItem[] = BULLET_STYLES.map((b) => ({ label: b.label, action: (a: AppState) => a.run(C.activeListKind(a.ed!) === 'bullet' ? C.setListStyle(b.id) : C.toggleList('bullet', b.id)) }));
  const numberItems: MenuItem[] = NUMBER_STYLES.map((b) => ({ label: b.label, action: (a: AppState) => a.run(C.activeListKind(a.ed!) === 'ordered' ? C.setListStyle(b.id) : C.toggleList('ordered', b.id)) }));
  const ALIGN_ICONS: Record<string, Component> = { left: I.TextAlignStart, center: I.TextAlignCenter, right: I.TextAlignEnd, justify: I.TextAlignJustify };
  const AlignIcon = $derived(ALIGN_ICONS[align] ?? I.TextAlignStart);
</script>

{#snippet btn(id: string, Icon: Component, opts: { label?: string } = {})}
  <button
    type="button"
    class="fp-icon-btn"
    aria-label={opts.label ?? getCommand(id).label}
    title={tip(id)}
    aria-pressed={getCommand(id).checked ? active(id) : undefined}
    disabled={!enabled(id)}
    onmousedown={(e) => e.preventDefault()}
    onclick={() => execute(app, id)}><Icon size={18} strokeWidth={2} /></button
  >
{/snippet}

{#snippet caret()}<I.ChevronDown size={14} />{/snippet}

<div class="tbar" role="toolbar" aria-label="Formatting">
  <div class="grp">
    <button type="button" class="fp-icon-btn" title={tip('tools.palette')} aria-label="Search the menus" onmousedown={(e) => e.preventDefault()} onclick={() => execute(app, 'tools.palette')}
      ><I.Search size={18} /></button
    >
    {@render btn('edit.undo', I.Undo2)}
    {@render btn('edit.redo', I.Redo2)}
    {@render btn('file.print', I.Printer)}
    {@render btn('tools.spellcheck', I.SpellCheck, { label: 'Spelling check' })}
    {@render btn('format.paint', I.PaintRoller)}
  </div>
  <div class="sep"></div>
  <button type="button" class="dd w-zoom" aria-haspopup="menu" title="Zoom" onmousedown={(e) => toggle('zoom', e)} onclick={(e) => { if (e.detail === 0) toggle('zoom', e); }}>{zoomLabel}{@render caret()}</button>
  <div class="sep"></div>
  <button type="button" class="dd w-style" aria-haspopup="listbox" title="Styles" disabled={ro} onmousedown={(e) => toggle('style', e)} onclick={(e) => { if (e.detail === 0) toggle('style', e); }}><span>{styleLabel}</span>{@render caret()}</button>
  <div class="sep"></div>
  <button type="button" class="dd w-font" aria-haspopup="listbox" title="Font" disabled={ro} onmousedown={(e) => toggle('font', e)} onclick={(e) => { if (e.detail === 0) toggle('font', e); }} style:font-family={fontStack(fontName || DEFAULT_FONT)}
    ><span>{fontName}</span>{@render caret()}</button
  >
  <div class="sep"></div>
  <div class="grp size">
    {@render btn('format.sizeDown', I.Minus)}
    <input
      class="size-input"
      aria-label="Font size"
      title="Font size"
      inputmode="decimal"
      value={sizeValue}
      disabled={ro}
      onfocus={(e) => {
        sizeDraft = sizeValue;
        anchor = e.currentTarget as HTMLElement;
        pop = 'size';
        (e.currentTarget as HTMLInputElement).select();
      }}
      oninput={(e) => (sizeDraft = (e.currentTarget as HTMLInputElement).value)}
      onkeydown={(e) => {
        if (e.key === 'Enter') applySize();
        else if (e.key === 'Escape') {
          sizeDraft = null;
          pop = null;
          app.editor?.focus();
        }
      }}
      onblur={() => {
        setTimeout(() => {
          if (pop === 'size') pop = null;
          sizeDraft = null;
        }, 150);
      }}
    />
    {@render btn('format.sizeUp', I.Plus)}
  </div>
  <div class="sep"></div>
  <div class="grp">
    {@render btn('format.bold', I.Bold)}
    {@render btn('format.italic', I.Italic)}
    {@render btn('format.underline', I.Underline)}
    <button type="button" class="fp-icon-btn color" title="Text colour" aria-label="Text colour" disabled={ro} onmousedown={(e) => toggle('color', e)} onclick={(e) => { if (e.detail === 0) toggle('color', e); }}>
      <I.Baseline size={18} /><span class="bar" style:background={textColor || '#000'}></span>
    </button>
    <button type="button" class="fp-icon-btn color" title="Highlight colour" aria-label="Highlight colour" disabled={ro} onmousedown={(e) => toggle('highlight', e)} onclick={(e) => { if (e.detail === 0) toggle('highlight', e); }}>
      <I.Highlighter size={18} /><span class="bar" style:background={highlight || 'transparent'}></span>
    </button>
  </div>
  <div class="sep"></div>
  <div class="grp">
    {@render btn('insert.link', I.Link)}
    {@render btn('insert.comment', I.MessageSquarePlus, { label: 'Add comment' })}
    <button type="button" class="fp-icon-btn" title="Insert image" aria-label="Insert image" aria-haspopup="menu" disabled={ro} onmousedown={(e) => toggle('image', e)} onclick={(e) => { if (e.detail === 0) toggle('image', e); }}><I.Image size={18} /></button>
    <button type="button" class="fp-icon-btn" title="Insert table" aria-label="Insert table" aria-haspopup="dialog" disabled={ro} onmousedown={(e) => toggle('table', e)} onclick={(e) => { if (e.detail === 0) toggle('table', e); }}><I.Table size={18} /></button>
  </div>
  <div class="sep"></div>
  <div class="grp">
    <button type="button" class="fp-icon-btn" title="Align" aria-label="Align" aria-haspopup="menu" disabled={ro} onmousedown={(e) => toggle('align', e)} onclick={(e) => { if (e.detail === 0) toggle('align', e); }}><AlignIcon size={18} /></button>
    <button type="button" class="fp-icon-btn" title="Line & paragraph spacing" aria-label="Line and paragraph spacing" aria-haspopup="menu" disabled={ro} onmousedown={(e) => toggle('spacing', e)} onclick={(e) => { if (e.detail === 0) toggle('spacing', e); }}
      ><I.ArrowUpDown size={18} /></button
    >
    {@render btn('format.list.check', I.ListChecks)}
    <span class="split">
      {@render btn('format.list.bullet', I.List)}
      <button type="button" class="fp-icon-btn mini" title="Bullet styles" aria-label="Bullet styles" disabled={ro} onmousedown={(e) => toggle('bullets', e)} onclick={(e) => { if (e.detail === 0) toggle('bullets', e); }}>{@render caret()}</button>
    </span>
    <span class="split">
      {@render btn('format.list.ordered', I.ListOrdered)}
      <button type="button" class="fp-icon-btn mini" title="Numbering styles" aria-label="Numbering styles" disabled={ro} onmousedown={(e) => toggle('numbers', e)} onclick={(e) => { if (e.detail === 0) toggle('numbers', e); }}>{@render caret()}</button>
    </span>
    {@render btn('format.outdent', I.ListIndentDecrease)}
    {@render btn('format.indent', I.ListIndentIncrease)}
    {@render btn('format.clear', I.RemoveFormatting)}
  </div>
  <div class="spacer"></div>
  <button type="button" class="dd mode" aria-haspopup="menu" title="Mode" onmousedown={(e) => toggle('mode', e)} onclick={(e) => { if (e.detail === 0) toggle('mode', e); }}>
    {#if app.mode === 'editing'}<I.Pencil size={16} /><span>Editing</span>{:else if app.mode === 'suggesting'}<I.Pencil size={16} /><span>Suggesting</span>{:else}<I.Eye size={16} /><span>Viewing</span>{/if}{@render caret()}
  </button>
  <button type="button" class="fp-icon-btn" title={app.compact ? 'Show the menus (Ctrl+Shift+F)' : 'Hide the menus (Ctrl+Shift+F)'} aria-label={app.compact ? 'Show the menus' : 'Hide the menus'} onclick={() => execute(app, 'view.compact')}>
    {#if app.compact}<I.ChevronDown size={18} />{:else}<I.ChevronUp size={18} />{/if}
  </button>
</div>

{#if pop && anchor}
  {@const r = anchor.getBoundingClientRect()}
  {#if pop === 'zoom'}
    <MenuList items={zoomItems} {app} x={r.left} y={r.bottom + 4} ignore={anchor} onclose={close} label="Zoom" />
  {:else if pop === 'spacing'}
    <MenuList items={spacingItems} {app} x={r.left} y={r.bottom + 4} ignore={anchor} onclose={close} label="Line spacing" />
  {:else if pop === 'image'}
    <MenuList items={imageItems} {app} x={r.left} y={r.bottom + 4} ignore={anchor} onclose={close} label="Insert image" />
  {:else if pop === 'mode'}
    <MenuList items={modeItems} {app} x={r.left} y={r.bottom + 4} ignore={anchor} onclose={close} label="Mode" />
  {:else if pop === 'bullets'}
    <MenuList items={bulletItems} {app} x={r.left} y={r.bottom + 4} ignore={anchor} onclose={close} label="Bullet styles" />
  {:else if pop === 'numbers'}
    <MenuList items={numberItems} {app} x={r.left} y={r.bottom + 4} ignore={anchor} onclose={close} label="Numbering styles" />
  {:else}
    <Popover {anchor} onclose={close} label={pop} focusFirst={pop !== 'size'}>
      {#if pop === 'style'}
        <div class="list styles" role="listbox" aria-label="Paragraph styles">
          {#each PARAGRAPH_STYLES as s (s.id)}
            <button
              type="button"
              role="option"
              aria-selected={styleId === s.id}
              class="opt"
              class:on={styleId === s.id}
              onclick={() => {
                close();
                execute(app, `format.style.${s.id}`);
              }}
              style:font-size="{Math.min(s.fontSize, 20) * 1.15}px"
              style:font-style={s.italic ? 'italic' : 'normal'}
              style:color={s.color}>{s.label}</button
            >
          {/each}
        </div>
      {:else if pop === 'font'}
        <div class="list fonts" role="listbox" aria-label="Fonts">
          {#each FONTS as f (f.name)}
            <button
              type="button"
              role="option"
              aria-selected={fontName === f.name}
              class="opt"
              class:on={fontName === f.name}
              style:font-family={f.stack}
              onclick={() => {
                close();
                app.run(C.setFontFamily(f.name === DEFAULT_FONT ? null : f.name));
              }}>{f.name}</button
            >
          {/each}
        </div>
      {:else if pop === 'size'}
        <div class="list sizes" role="listbox" aria-label="Font sizes">
          {#each FONT_SIZES as s (s)}
            <button
              type="button"
              role="option"
              aria-selected={fontSize === s}
              class="opt"
              class:on={fontSize === s}
              onmousedown={(e) => e.preventDefault()}
              onclick={() => {
                sizeDraft = null;
                close();
                app.run(C.setFontSize(s));
              }}>{s}</button
            >
          {/each}
        </div>
      {:else if pop === 'color'}
        <ColorPicker
          value={textColor}
          resetLabel="Automatic (black)"
          onpick={(c) => {
            close();
            app.run(C.setTextColor(c));
          }}
        />
      {:else if pop === 'highlight'}
        <ColorPicker
          value={highlight}
          resetLabel="None"
          onpick={(c) => {
            close();
            app.run(C.setHighlight(c));
          }}
        />
      {:else if pop === 'table'}
        <TableGrid
          onpick={(r2, c2) => {
            close();
            app.run(C.insertTable(r2, c2));
          }}
        />
      {:else if pop === 'align'}
        <div class="aligns">
          {@render btn('format.align.left', I.TextAlignStart)}
          {@render btn('format.align.center', I.TextAlignCenter)}
          {@render btn('format.align.right', I.TextAlignEnd)}
          {@render btn('format.align.justify', I.TextAlignJustify)}
        </div>
      {/if}
    </Popover>
  {/if}
{/if}

<style>
  .tbar {
    display: flex;
    align-items: center;
    gap: 2px;
    height: var(--fp-toolbar-h);
    margin: 0 var(--fp-space-3) var(--fp-space-3);
    padding: 0 var(--fp-space-3);
    border-radius: var(--fp-radius-pill);
    background: var(--fp-surface-2);
    overflow-x: auto;
    overflow-y: hidden;
    scrollbar-width: none;
  }
  .tbar::-webkit-scrollbar {
    display: none;
  }
  .grp {
    display: flex;
    align-items: center;
    gap: 1px;
    flex: none;
  }
  .sep {
    flex: none;
    width: 1px;
    height: 20px;
    background: var(--fp-border-strong);
    margin: 0 var(--fp-space-2);
  }
  .spacer {
    flex: 1;
    min-width: 8px;
  }
  .dd {
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: space-between;
    gap: 2px;
    height: 28px;
    padding: 0 4px 0 8px;
    border: none;
    border-radius: var(--fp-radius-sm);
    background: transparent;
    white-space: nowrap;
    font-size: var(--fp-text-md);
  }
  .dd span {
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .dd:hover:not(:disabled) {
    background: var(--fp-hover);
  }
  .dd:disabled {
    opacity: 0.4;
    cursor: default;
  }
  .w-zoom {
    width: 70px;
  }
  .w-style {
    width: 118px;
  }
  .w-font {
    width: 118px;
  }
  .mode {
    gap: 6px;
    padding: 0 6px 0 10px;
  }
  .size-input {
    width: 38px;
    height: 26px;
    text-align: center;
    border: 1px solid var(--fp-border-strong);
    border-radius: var(--fp-radius-sm);
    background: transparent;
    padding: 0;
  }
  .size-input:focus {
    outline: 2px solid var(--fp-accent);
    border-color: transparent;
  }
  .color {
    position: relative;
    flex-direction: column;
  }
  .color .bar {
    position: absolute;
    left: 6px;
    right: 6px;
    bottom: 3px;
    height: 3px;
    border-radius: 1px;
    border: 1px solid rgba(0, 0, 0, 0.1);
  }
  .split {
    display: inline-flex;
    align-items: center;
  }
  .mini {
    width: 14px;
    margin-left: -2px;
  }
  .list {
    display: grid;
    max-height: 60vh;
    overflow: auto;
    min-width: 180px;
    margin: -4px;
  }
  .opt {
    border: none;
    background: none;
    text-align: left;
    padding: 6px 14px;
    border-radius: var(--fp-radius-sm);
    white-space: nowrap;
  }
  .opt:hover {
    background: var(--fp-hover);
  }
  .opt.on {
    background: var(--fp-active);
  }
  .sizes {
    min-width: 64px;
  }
  .sizes .opt {
    text-align: center;
  }
  .aligns {
    display: flex;
    gap: 2px;
  }
  @media (max-width: 600px) {
    .tbar {
      margin: 0 0 var(--fp-space-2);
      border-radius: 0;
    }
  }
</style>
