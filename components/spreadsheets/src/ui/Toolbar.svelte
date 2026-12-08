<script lang="ts">
  import type { App, MenuItem } from './state.svelte';
  import Icon from './Icon.svelte';
  import * as I from './icons';
  import ColorPalette from './ColorPalette.svelte';
  import { numberFormatItems, insertFunction, MOD } from './menus';
  import type { BorderStyle } from '../model/types';
  import type { BorderMode } from '../model/commands';

  let { app }: { app: App } = $props();

  const FONTS = ['Arial', 'Calibri', 'Cambria', 'Courier New', 'Georgia', 'Helvetica', 'Times New Roman', 'Trebuchet MS', 'Verdana', 'Roboto Mono'];
  let palette = $state<{ kind: 'color' | 'fill' | 'border'; x: number; y: number } | null>(null);
  let borderColor = $state('#000000');
  let borderStyle = $state<BorderStyle>('thin');
  let sizeText = $state('10');

  const st = $derived.by(() => {
    void app.version;
    const { row, col } = app.sel.active;
    return app.sheet.get(row, col)?.s ?? {};
  });
  $effect(() => {
    sizeText = String(st.size ?? 10);
  });

  const ro = $derived(app.readOnly);

  function menuAt(e: MouseEvent, items: MenuItem[]) {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    app.menu = { x: r.left, y: r.bottom + 2, items };
  }
  function paletteAt(e: MouseEvent, kind: 'color' | 'fill' | 'border') {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    palette = { kind, x: r.left, y: r.bottom + 2 };
  }

  function setSize(n: number) {
    const v = Math.max(6, Math.min(72, Math.round(n)));
    app.setStyle({ size: v }, 'Font size');
    sizeText = String(v);
  }

  function borders(mode: BorderMode) {
    app.setBorders(mode, { style: borderStyle, color: borderColor });
  }

  const borderItems = (): MenuItem[] => [
    { label: 'All borders', action: () => borders('all') },
    { label: 'Outer borders', action: () => borders('outer') },
    { label: 'Inner borders', action: () => borders('inner') },
    { label: 'Horizontal borders', action: () => borders('horizontal') },
    { label: 'Vertical borders', action: () => borders('vertical') },
    { label: 'Top border', action: () => borders('top') },
    { label: 'Bottom border', action: () => borders('bottom') },
    { label: 'Left border', action: () => borders('left') },
    { label: 'Right border', action: () => borders('right') },
    { label: 'Clear borders', action: () => borders('none') },
    { separator: true },
    {
      label: 'Border style',
      submenu: (['thin', 'medium', 'thick', 'dashed', 'dotted', 'double'] as BorderStyle[]).map((s) => ({ label: s[0].toUpperCase() + s.slice(1), checked: borderStyle === s, action: () => (borderStyle = s) })),
    },
  ];
  const alignItems = (): MenuItem[] => [
    { label: 'Left', checked: st.halign === 'left', action: () => app.setStyle({ halign: 'left' }, 'Align') },
    { label: 'Center', checked: st.halign === 'center', action: () => app.setStyle({ halign: 'center' }, 'Align') },
    { label: 'Right', checked: st.halign === 'right', action: () => app.setStyle({ halign: 'right' }, 'Align') },
  ];
  const valignItems = (): MenuItem[] => [
    { label: 'Top', checked: st.valign === 'top', action: () => app.setStyle({ valign: 'top' }, 'Align') },
    { label: 'Middle', checked: st.valign === 'middle', action: () => app.setStyle({ valign: 'middle' }, 'Align') },
    { label: 'Bottom', checked: !st.valign || st.valign === 'bottom', action: () => app.setStyle({ valign: 'bottom' }, 'Align') },
  ];
  const wrapItems = (): MenuItem[] => [
    { label: 'Overflow', checked: !st.wrap, action: () => app.setWrap(false) },
    { label: 'Wrap', checked: !!st.wrap, action: () => app.setWrap(true) },
  ];
  const mergeItems = (): MenuItem[] => [
    { label: 'Merge all', action: () => app.merge('all') },
    { label: 'Merge horizontally', action: () => app.merge('horizontal') },
    { label: 'Merge vertically', action: () => app.merge('vertical') },
    { label: 'Unmerge', action: () => app.merge('unmerge') },
  ];
  const fnItems = (): MenuItem[] => ['SUM', 'AVERAGE', 'COUNT', 'MAX', 'MIN'].map((f) => ({ label: f, action: () => insertFunction(app, f) })).concat([
    { label: 'More functions…', action: () => (app.dialog = { kind: 'functions' }) },
  ]);
  const isMerged = $derived.by(() => {
    void app.version;
    const r = app.primary;
    return !!app.sheet.mergeAt(r.r1, r.c1);
  });
  const alignIcon = $derived(st.halign === 'center' ? I.alignCenter : st.halign === 'right' ? I.alignRight : I.alignLeft);
  const valignIcon = $derived(st.valign === 'top' ? I.alignTop : st.valign === 'middle' ? I.alignMiddle : I.alignBottom);
</script>

<!-- svelte-ignore a11y_click_events_have_key_events -->
<div
  class="toolbar"
  role="toolbar"
  tabindex="-1"
  aria-label="Formatting"
  data-testid="toolbar"
  onclick={(e) => {
    // Return keyboard focus to the sheet after a toolbar action.
    if (!(e.target as HTMLElement).closest('input, select') && !app.menu) app.focusGrid();
  }}
>
  <button class="tb" title="Undo ({MOD}Z)" aria-label="Undo" disabled={ro || !app.wb.undoStack.length || app.version < 0} onclick={() => app.undo()}><Icon path={I.undo} /></button>
  <button class="tb" title="Redo ({MOD}Y)" aria-label="Redo" disabled={ro || !app.wb.redoStack.length || app.version < 0} onclick={() => app.redo()}><Icon path={I.redo} /></button>
  <select class="sel zoom" aria-label="Zoom" title="Zoom" value={String(Math.round(app.zoom * 100))} onchange={(e) => app.setZoom(Number((e.currentTarget as HTMLSelectElement).value) / 100)}>
    {#each [50, 75, 90, 100, 125, 150, 200] as z}<option value={String(z)}>{z}%</option>{/each}
    {#if ![50, 75, 90, 100, 125, 150, 200].includes(Math.round(app.zoom * 100))}<option value={String(Math.round(app.zoom * 100))}>{Math.round(app.zoom * 100)}%</option>{/if}
  </select>
  <span class="div"></span>
  <button class="tb" title="Format as currency" aria-label="Format as currency" disabled={ro} onclick={() => app.setFormat('$#,##0.00')}><Icon path={I.currency} /></button>
  <button class="tb" title="Format as percent" aria-label="Format as percent" disabled={ro} onclick={() => app.setFormat('0.00%')}><Icon path={I.percent} /></button>
  <button class="tb" title="Decrease decimal places" aria-label="Decrease decimal places" disabled={ro} onclick={() => app.changeDecimals(-1)}><Icon path={I.decDecrease} /></button>
  <button class="tb" title="Increase decimal places" aria-label="Increase decimal places" disabled={ro} onclick={() => app.changeDecimals(1)}><Icon path={I.decIncrease} /></button>
  <button class="tb txt" title="More formats" aria-label="More formats" disabled={ro} onclick={(e) => menuAt(e, numberFormatItems(app))}>123<Icon path={I.caret} size={16} /></button>
  <span class="div"></span>
  <select class="sel font" aria-label="Font" title="Font" disabled={ro} value={st.font ?? 'Arial'} onchange={(e) => app.setStyle({ font: (e.currentTarget as HTMLSelectElement).value === 'Arial' ? undefined : (e.currentTarget as HTMLSelectElement).value }, 'Font')}>
    {#each FONTS as f}<option value={f} style="font-family:{f}">{f}</option>{/each}
    {#if st.font && !FONTS.includes(st.font)}<option value={st.font}>{st.font}</option>{/if}
  </select>
  <span class="div"></span>
  <button class="tb" title="Decrease font size" aria-label="Decrease font size" disabled={ro} onclick={() => setSize((st.size ?? 10) - 1)}><Icon path={I.minus} size={16} /></button>
  <input
    class="size"
    aria-label="Font size"
    disabled={ro}
    bind:value={sizeText}
    onkeydown={(e) => {
      if (e.key === 'Enter') {
        const n = Number(sizeText);
        if (Number.isFinite(n)) setSize(n);
        app.focusGrid();
      }
    }}
  />
  <button class="tb" title="Increase font size" aria-label="Increase font size" disabled={ro} onclick={() => setSize((st.size ?? 10) + 1)}><Icon path={I.plus} size={16} /></button>
  <span class="div"></span>
  <button class="tb" class:on={st.bold} title="Bold ({MOD}B)" aria-label="Bold" aria-pressed={!!st.bold} disabled={ro} onclick={() => app.toggleStyle('bold')} data-testid="tb-bold"><Icon path={I.bold} /></button>
  <button class="tb" class:on={st.italic} title="Italic ({MOD}I)" aria-label="Italic" aria-pressed={!!st.italic} disabled={ro} onclick={() => app.toggleStyle('italic')}><Icon path={I.italic} /></button>
  <button class="tb" class:on={st.underline} title="Underline ({MOD}U)" aria-label="Underline" aria-pressed={!!st.underline} disabled={ro} onclick={() => app.toggleStyle('underline')}><Icon path={I.underline} /></button>
  <button class="tb" class:on={st.strike} title="Strikethrough" aria-label="Strikethrough" aria-pressed={!!st.strike} disabled={ro} onclick={() => app.toggleStyle('strike')}><Icon path={I.strike} /></button>
  <button class="tb color" title="Text color" aria-label="Text color" disabled={ro} onclick={(e) => paletteAt(e, 'color')}>
    <Icon path={I.textColor} /><span class="bar" style="background:{st.color ?? 'var(--color-text)'}"></span>
  </button>
  <span class="div"></span>
  <button class="tb color" title="Fill color" aria-label="Fill color" disabled={ro} onclick={(e) => paletteAt(e, 'fill')}>
    <Icon path={I.fillColor} /><span class="bar" style="background:{st.fill ?? 'transparent'}"></span>
  </button>
  <button class="tb" title="Borders" aria-label="Borders" disabled={ro} onclick={(e) => menuAt(e, borderItems())}><Icon path={I.borderAll} /></button>
  <button class="tb color" title="Border color" aria-label="Border color" disabled={ro} onclick={(e) => paletteAt(e, 'border')}>
    <Icon path={I.paintFormat} /><span class="bar" style="background:{borderColor}"></span>
  </button>
  <button class="tb" class:on={isMerged} title="Merge cells" aria-label="Merge cells" disabled={ro} onclick={() => app.merge(isMerged ? 'unmerge' : 'all')}><Icon path={I.merge} /></button>
  <button class="tb narrow" title="Merge options" aria-label="Merge options" disabled={ro} onclick={(e) => menuAt(e, mergeItems())}><Icon path={I.caret} size={16} /></button>
  <span class="div"></span>
  <button class="tb" title="Horizontal align" aria-label="Horizontal align" disabled={ro} onclick={(e) => menuAt(e, alignItems())}><Icon path={alignIcon} /><Icon path={I.caret} size={14} /></button>
  <button class="tb" title="Vertical align" aria-label="Vertical align" disabled={ro} onclick={(e) => menuAt(e, valignItems())}><Icon path={valignIcon} /><Icon path={I.caret} size={14} /></button>
  <button class="tb" class:on={st.wrap} title="Text wrapping" aria-label="Text wrapping" disabled={ro} onclick={(e) => menuAt(e, wrapItems())}><Icon path={I.wrap} /><Icon path={I.caret} size={14} /></button>
  <span class="div"></span>
  <button class="tb" title="Insert comment" aria-label="Insert comment" disabled={app.access === 'viewer'} onclick={() => app.addComment()}><Icon path={I.comment} /></button>
  <button class="tb" title="Insert chart" aria-label="Insert chart" disabled={ro} onclick={() => app.insertChart()} data-testid="tb-chart"><Icon path={I.chart} /></button>
  <button class="tb" class:on={!!app.sheet.meta.filter} title="Create a filter" aria-label="Create a filter" disabled={ro} onclick={() => app.toggleFilter()}><Icon path={I.filter} /></button>
  <button class="tb" title="Functions" aria-label="Functions" disabled={ro} onclick={(e) => menuAt(e, fnItems())}><Icon path={I.sigma} /><Icon path={I.caret} size={14} /></button>
</div>

{#if palette}
  <ColorPalette
    x={palette.x}
    y={palette.y}
    resetLabel={palette.kind === 'border' ? 'Black (default)' : 'Reset'}
    onclose={() => (palette = null)}
    onpick={(c) => {
      const k = palette?.kind;
      if (k === 'color') app.setStyle({ color: c ?? undefined }, 'Text color');
      else if (k === 'fill') app.setStyle({ fill: c ?? undefined }, 'Fill color');
      else borderColor = c ?? '#000000';
      app.focusGrid();
    }}
  />
{/if}

<style>
  .toolbar {
    display: flex;
    align-items: center;
    gap: 1px;
    margin: var(--space-2) var(--space-3);
    padding: 3px var(--space-3);
    background: var(--color-surface-2);
    border-radius: var(--radius-pill);
    overflow-x: auto;
    scrollbar-width: none;
    flex: none;
  }
  .tb {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    height: 28px;
    min-width: 28px;
    padding: 0 3px;
    border: 0;
    border-radius: var(--radius-sm);
    background: none;
    color: var(--color-text);
    cursor: pointer;
    flex: none;
  }
  .tb.narrow {
    min-width: 16px;
    padding: 0;
  }
  .tb.txt {
    font-size: var(--text-md);
    gap: 0;
  }
  .tb:hover:not(:disabled) {
    background: var(--color-hover);
  }
  .tb.on {
    background: var(--color-active);
    color: var(--color-primary);
  }
  .tb:disabled {
    opacity: 0.38;
    cursor: default;
  }
  .tb.color {
    flex-direction: column;
    gap: 0;
    height: 28px;
  }
  .bar {
    width: 16px;
    height: 3px;
    margin-top: -3px;
    border: 1px solid var(--color-border);
  }
  .div {
    width: 1px;
    height: 20px;
    margin: 0 var(--space-2);
    background: var(--color-border-strong);
    flex: none;
  }
  .sel {
    height: 28px;
    border: 0;
    border-radius: var(--radius-sm);
    background: transparent;
    font-size: var(--text-md);
    padding: 0 var(--space-1);
    cursor: pointer;
    flex: none;
  }
  .sel:hover {
    background: var(--color-hover);
  }
  .zoom {
    width: 64px;
  }
  .font {
    width: 120px;
  }
  .size {
    width: 34px;
    height: 24px;
    text-align: center;
    border: 1px solid var(--color-border-strong);
    border-radius: var(--radius-sm);
    background: var(--color-bg);
    flex: none;
  }
</style>
