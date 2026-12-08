<script lang="ts">
  import { ed } from '../editor/store.svelte';
  import * as A from '../editor/actions';
  import * as C from '../model/commands';
  import { SHAPE_LABELS } from '../editor/menus';
  import { SHAPE_KINDS, type ArrowKind, type DashKind } from '../model/types';
  import { FONT_FAMILIES, FONT_SIZES, THEMES } from '../model/themes';
  import { resolveFont } from '../model/util';
  import Icon from './Icon.svelte';
  import DropButton from './DropButton.svelte';
  import ColorPicker from './ColorPicker.svelte';

  const sel = $derived(ed.selected);
  const hasText = $derived(!!ed.editing || sel.some((e) => e.type === 'shape' || e.type === 'table'));
  const shapes = $derived(sel.filter((e) => e.type === 'shape'));
  const lines = $derived(sel.filter((e) => e.type === 'line'));
  const image = $derived(sel.length === 1 && sel[0].type === 'image' ? sel[0] : null);
  const table = $derived(sel.length === 1 && sel[0].type === 'table' ? sel[0] : null);
  const chart = $derived(sel.length === 1 && sel[0].type === 'chart' ? sel[0] : null);
  const style = $derived.by(() => {
    void ed.version;
    void ed.textRange;
    return ed.textStyle;
  });
  const para = $derived.by(() => {
    void ed.version;
    void ed.textRange;
    return ed.paragraph;
  });
  const zoomLabel = $derived(ed.zoom === null ? 'Fit' : `${Math.round(ed.zoom * 100)}%`);
  let sizeInput = $state('');
  $effect(() => {
    sizeInput = style.size ? String(Math.round(style.size * 10) / 10) : '';
  });

  function setSize(v: number) {
    if (!Number.isFinite(v) || v <= 0) return;
    A.formatText({ size: Math.max(1, Math.min(400, Math.round(v * 10) / 10)) });
  }
  function stepSize(d: number) {
    const cur = style.size ?? 18;
    const list = FONT_SIZES;
    const next = d > 0 ? list.find((s) => s > cur) ?? cur + 8 : [...list].reverse().find((s) => s < cur) ?? Math.max(1, cur - 1);
    setSize(next);
  }

  function shapeProp(patch: Record<string, unknown>, label: string) {
    const ids = sel.filter((e) => e.type === 'shape' || e.type === 'image' || e.type === 'line').map((e) => e.id);
    if (ids.length) ed.exec(label, C.updateElements(ed.ref, ids, (e) => {
      for (const [k, v] of Object.entries(patch)) {
        if (k.startsWith('stroke.')) (e as any).stroke = { ...(e as any).stroke, [k.slice(7)]: v };
        else (e as any)[k] = v;
      }
    }));
  }

  const strokeOf = $derived((shapes[0] ?? lines[0] ?? image)?.stroke);
  const fontName = $derived(style.font ? resolveFont(style.font, ed.doc.theme) : '');
  const arrowItems = (end: 'startArrow' | 'endArrow') =>
    (['none', 'arrow', 'triangle', 'oval', 'diamond'] as ArrowKind[]).map((a) => ({
      label: a === 'none' ? 'None' : a[0].toUpperCase() + a.slice(1),
      checked: lines[0]?.type === 'line' && lines[0][end] === a,
      action: () => shapeProp({ [end]: a }, 'Arrow style'),
    }));
  const tool = $derived(ed.tool);
  const canUndo = $derived.by(() => {
    void ed.version;
    return ed.history.canUndo();
  });
  const canRedo = $derived.by(() => {
    void ed.version;
    return ed.history.canRedo();
  });
</script>

<div class="toolbar" role="toolbar" aria-label="Editing toolbar">
  <button class="icon-btn" title="Undo ({'Ctrl+Z'})" aria-label="Undo" data-testid="undo" disabled={!canUndo} onmousedown={(e) => e.preventDefault()} onclick={() => ed.undo()}><Icon name="undo" /></button>
  <button class="icon-btn" title="Redo (Ctrl+Y)" aria-label="Redo" data-testid="redo" disabled={!canRedo} onmousedown={(e) => e.preventDefault()} onclick={() => ed.redo()}><Icon name="redo" /></button>
  <button class="icon-btn" title="Print (Ctrl+P)" aria-label="Print" onclick={() => A.printDoc()}><Icon name="print" /></button>
  <span class="div"></span>
  <button class="icon-btn" title="Zoom out" aria-label="Zoom out" onclick={() => A.zoomBy(0.8)}><Icon name="zoomOut" /></button>
  <DropButton label="Zoom" text={zoomLabel} width="64px" testId="zoom" items={() => [
    { label: 'Fit', action: () => A.setZoom(null), checked: ed.zoom === null },
    ...[0.5, 0.75, 1, 1.5, 2].map((z) => ({ label: `${z * 100}%`, action: () => A.setZoom(z), checked: ed.zoom === z })),
  ]} />
  <button class="icon-btn" title="Zoom in" aria-label="Zoom in" onclick={() => A.zoomBy(1.25)}><Icon name="zoomIn" /></button>
  <span class="div"></span>
  <button class="icon-btn" class:on={tool.kind === 'select'} title="Select (Esc)" aria-label="Select" onclick={() => (ed.tool = { kind: 'select' })}><Icon name="cursor" /></button>
  <button class="icon-btn" class:on={tool.kind === 'text'} title="Text box: drag on the slide" aria-label="Text box" data-testid="tool-text" onclick={() => (ed.tool = { kind: 'text' })}><Icon name="text" /></button>
  <DropButton icon="image" label="Insert image" testId="tool-image" items={() => [
    { label: 'Upload from computer', action: () => A.insertImageFromFile() },
    ...(A.isHosted() ? [] : [{ label: 'By URL', action: () => (ed.dialog = { kind: 'image-url' }) }]),
  ]} />
  <DropButton icon="shape" label="Shape: pick one, then drag on the slide" testId="tool-shape" items={() => SHAPE_KINDS.map((s) => ({ label: SHAPE_LABELS[s], checked: tool.kind === 'shape' && tool.shape === s, action: () => (ed.tool = { kind: 'shape', shape: s }), testId: `tool-shape-${s}` }))} />
  <DropButton icon="line" label="Line: pick one, then drag on the slide" testId="tool-line" items={() => [
    { label: 'Line', action: () => (ed.tool = { kind: 'line', arrow: false }), testId: 'tool-line-line' },
    { label: 'Arrow', action: () => (ed.tool = { kind: 'line', arrow: true }), testId: 'tool-line-arrow' },
    { label: 'Connector', action: () => (ed.tool = { kind: 'connector', elbow: false }), testId: 'tool-line-connector' },
    { label: 'Elbow connector', action: () => (ed.tool = { kind: 'connector', elbow: true }), testId: 'tool-line-elbow' },
  ]} />
  <span class="div"></span>

  {#if shapes.length || image || lines.length}
    {#if shapes.length}
      <ColorPicker label="Fill colour" icon="fill" value={shapes[0].type === 'shape' ? shapes[0].fill : null} testId="fill-color" onpick={(c) => shapeProp({ fill: c }, 'Fill colour')} />
    {/if}
    <ColorPicker label={lines.length ? 'Line colour' : 'Border colour'} icon="border" value={strokeOf?.color} allowNone={!lines.length} testId="border-color" onpick={(c) => shapeProp({ 'stroke.color': c }, 'Border colour')} />
    <DropButton icon="borderWeight" label="Border weight" items={() => [1, 2, 3, 4, 6, 8, 12].map((w) => ({ label: `${w} px`, checked: strokeOf?.width === w, action: () => shapeProp({ 'stroke.width': w, ...(strokeOf?.color ? {} : { 'stroke.color': 'theme:dk1' }) }, 'Border weight') }))} />
    <DropButton icon="dash" label="Border dash" items={() => (['solid', 'dash', 'dot', 'dashDot'] as DashKind[]).map((d) => ({ label: { solid: 'Solid', dash: 'Dash', dot: 'Dot', dashDot: 'Dash-dot' }[d], checked: strokeOf?.dash === d, action: () => shapeProp({ 'stroke.dash': d }, 'Border dash') }))} />
    {#if lines.length}
      <DropButton text="Start" label="Line start" items={() => arrowItems('startArrow')} />
      <DropButton text="End" label="Line end" items={() => arrowItems('endArrow')} />
    {/if}
    <span class="div"></span>
  {/if}

  {#if image}
    <button class="icon-btn" class:on={ed.cropping === image.id} title="Crop image (double-click)" aria-label="Crop image" data-testid="crop" onclick={() => (ed.cropping = ed.cropping === image.id ? null : image.id)}><Icon name="crop" /></button>
    <button class="btn small" onclick={() => ed.exec('Reset crop', C.updateElements(ed.ref, [image.id], { crop: { l: 0, t: 0, r: 0, b: 0 } }))}>Reset image</button>
    <button class="btn small" onclick={() => A.replaceImage()}>Replace</button>
    <span class="div"></span>
  {/if}

  {#if chart}
    <button class="btn small" data-testid="edit-chart" onclick={() => (ed.dialog = { kind: 'chartData', data: { id: chart.id } })}><Icon name="chart" size={16} /> Edit data</button>
    <span class="div"></span>
  {/if}

  {#if table}
    <button class="btn small" title="Add row below" onclick={() => ed.exec('Insert row', C.insertTableRow(ed.ref, table.id, (ed.editing?.cell?.[0] ?? table.rows.length - 1) + 1))}>+ Row</button>
    <button class="btn small" title="Add column right" onclick={() => ed.exec('Insert column', C.insertTableColumn(ed.ref, table.id, (ed.editing?.cell?.[1] ?? table.colWidths.length - 1) + 1))}>+ Column</button>
    <ColorPicker label="Cell fill" icon="fill" value={ed.editing?.cell ? table.rows[ed.editing.cell[0]]?.cells[ed.editing.cell[1]]?.fill : null} onpick={(c) => ed.exec('Cell fill', C.setCellFill(ed.ref, table.id, ed.editing?.cell ? [ed.editing.cell] : 'all', c))} />
    <span class="div"></span>
  {/if}

  {#if hasText}
    <DropButton label="Font" text={fontName || 'Font'} width="132px" testId="font-family" items={() => [
      { label: `Theme heading (${ed.doc.theme.fonts.heading})`, action: () => A.formatText({ font: 'theme:heading' }) },
      { label: `Theme body (${ed.doc.theme.fonts.body})`, action: () => A.formatText({ font: 'theme:body' }) },
      { separator: true },
      ...FONT_FAMILIES.map((f) => ({ label: f, checked: fontName === f, action: () => A.formatText({ font: f }), testId: `font-${f.replace(/\s/g, '-')}` })),
    ]} />
    <span class="div"></span>
    <button class="icon-btn" title="Decrease font size" aria-label="Decrease font size" onmousedown={(e) => e.preventDefault()} onclick={() => stepSize(-1)}><Icon name="minus" size={16} /></button>
    <input
      class="input size"
      aria-label="Font size"
      data-testid="font-size"
      bind:value={sizeInput}
      onkeydown={(e) => { if (e.key === 'Enter') { setSize(parseFloat(sizeInput)); (e.currentTarget as HTMLInputElement).blur(); } }}
      onchange={() => setSize(parseFloat(sizeInput))}
    />
    <button class="icon-btn" title="Increase font size" aria-label="Increase font size" onmousedown={(e) => e.preventDefault()} onclick={() => stepSize(1)}><Icon name="plus" size={16} /></button>
    <span class="div"></span>
    <button class="icon-btn" class:on={style.bold} title="Bold (Ctrl+B)" aria-label="Bold" aria-pressed={!!style.bold} data-testid="bold" onmousedown={(e) => e.preventDefault()} onclick={() => A.toggleStyle('bold')}><Icon name="bold" /></button>
    <button class="icon-btn" class:on={style.italic} title="Italic (Ctrl+I)" aria-label="Italic" aria-pressed={!!style.italic} data-testid="italic" onmousedown={(e) => e.preventDefault()} onclick={() => A.toggleStyle('italic')}><Icon name="italic" /></button>
    <button class="icon-btn" class:on={style.underline} title="Underline (Ctrl+U)" aria-label="Underline" aria-pressed={!!style.underline} data-testid="underline" onmousedown={(e) => e.preventDefault()} onclick={() => A.toggleStyle('underline')}><Icon name="underline" /></button>
    <button class="icon-btn" class:on={style.strike} title="Strikethrough" aria-label="Strikethrough" onmousedown={(e) => e.preventDefault()} onclick={() => A.toggleStyle('strike')}><Icon name="strike" /></button>
    <ColorPicker label="Text colour" icon="color" value={style.color} allowNone={false} testId="text-color" onpick={(c) => A.formatText({ color: c })} />
    <ColorPicker label="Highlight colour" icon="highlight" value={style.highlight} testId="highlight-color" onpick={(c) => A.formatText({ highlight: c })} />
    <button class="icon-btn" title="Insert link (Ctrl+K)" aria-label="Insert link" onmousedown={(e) => e.preventDefault()} onclick={() => (ed.dialog = { kind: 'link' })}><Icon name="link" /></button>
    <span class="div"></span>
    <DropButton icon={para?.align === 'center' ? 'alignCenter' : para?.align === 'right' ? 'alignRight' : para?.align === 'justify' ? 'alignJustify' : 'alignLeft'} label="Align" testId="text-align" items={() => [
      { label: 'Left', checked: !para?.align || para.align === 'left', action: () => A.formatParagraph({ align: 'left' }), testId: 'text-align-left' },
      { label: 'Center', checked: para?.align === 'center', action: () => A.formatParagraph({ align: 'center' }), testId: 'text-align-center' },
      { label: 'Right', checked: para?.align === 'right', action: () => A.formatParagraph({ align: 'right' }), testId: 'text-align-right' },
      { label: 'Justified', checked: para?.align === 'justify', action: () => A.formatParagraph({ align: 'justify' }) },
    ]} />
    <DropButton icon="lineSpacing" label="Line & paragraph spacing" items={() => [
      ...[1, 1.15, 1.5, 2].map((v) => ({ label: v === 1 ? 'Single' : v === 2 ? 'Double' : String(v), checked: (para?.lineHeight ?? 1) === v, action: () => A.formatParagraph({ lineHeight: v }) })),
      { separator: true },
      { label: 'Add space before', action: () => A.formatParagraph((p) => ({ spaceBefore: (p.spaceBefore ?? 0) + 6 })) },
      { label: 'Add space after', action: () => A.formatParagraph((p) => ({ spaceAfter: (p.spaceAfter ?? 0) + 6 })) },
      { label: 'Remove spacing', action: () => A.formatParagraph({ spaceBefore: undefined, spaceAfter: undefined }) },
    ]} />
    <button class="icon-btn" class:on={para?.list === 'bullet'} title="Bulleted list (Ctrl+Shift+8)" aria-label="Bulleted list" data-testid="bullets" onmousedown={(e) => e.preventDefault()} onclick={() => A.toggleList('bullet')}><Icon name="bullets" /></button>
    <button class="icon-btn" class:on={para?.list === 'number'} title="Numbered list (Ctrl+Shift+7)" aria-label="Numbered list" data-testid="numbers" onmousedown={(e) => e.preventDefault()} onclick={() => A.toggleList('number')}><Icon name="numbers" /></button>
    <button class="icon-btn" title="Decrease indent" aria-label="Decrease indent" onmousedown={(e) => e.preventDefault()} onclick={() => A.indent(-1)}><Icon name="indentLess" /></button>
    <button class="icon-btn" title="Increase indent" aria-label="Increase indent" onmousedown={(e) => e.preventDefault()} onclick={() => A.indent(1)}><Icon name="indentMore" /></button>
    <button class="icon-btn" title="Clear formatting (Ctrl+\)" aria-label="Clear formatting" onmousedown={(e) => e.preventDefault()} onclick={() => A.clearFormatting()}><Icon name="clear" /></button>
    <span class="div"></span>
  {/if}

  {#if !sel.length && !ed.editing}
    <button class="btn small" data-testid="tb-background" onclick={() => { ed.ui.panel = true; ed.panelTab = 'slide'; }}><Icon name="background" size={16} /> Background</button>
    {#if ed.mode === 'slides'}
      <DropButton text="Layout" label="Apply layout" testId="tb-layout" items={() => ed.doc.layouts.map((l) => ({ label: l.name, checked: l.id === ed.slide.layoutId, action: () => A.applyLayout(l.id) }))} />
    {/if}
    <DropButton text="Theme" label="Change theme" testId="tb-theme" items={() => THEMES.map((t) => ({ label: t.name, checked: ed.doc.theme.id === t.id, action: () => ed.exec('Change theme', C.setTheme(t)), testId: `theme-${t.id}` }))} />
    {#if ed.mode === 'slides'}
      <button class="btn small" data-testid="tb-transition" onclick={() => { ed.ui.panel = true; ed.panelTab = 'animate'; }}><Icon name="transition" size={16} /> Transition</button>
    {/if}
  {/if}

  <span class="grow"></span>
  <button class="icon-btn" class:on={ed.ui.notes} title="Speaker notes" aria-label="Toggle speaker notes" onclick={() => { ed.ui.notes = !ed.ui.notes; ed.savePrefs(); }}><Icon name="notes" /></button>
  <button class="icon-btn" class:on={ed.ui.panel} title="Format options" aria-label="Toggle format options panel" data-testid="toggle-panel" onclick={() => { ed.ui.panel = !ed.ui.panel; ed.savePrefs(); }}><Icon name="panel" /></button>
</div>

<style>
  .toolbar {
    display: flex;
    align-items: center;
    gap: 2px;
    flex-wrap: wrap;
    row-gap: 0;
    min-height: var(--h-toolbar);
    margin: 0 var(--sp-3) var(--sp-2);
    padding: 0 var(--sp-3);
    background: var(--c-surface-2);
    /* Wraps onto a second row on narrow windows so every control stays reachable. */
    border-radius: 20px;
    flex: none;
  }
  .toolbar > :global(*) {
    flex: none;
  }
  .div {
    width: 1px;
    height: 20px;
    background: var(--c-border-strong);
    margin: 0 3px;
    flex: none;
  }
  .grow {
    flex: 1;
  }
  .size {
    width: 44px;
    height: 26px;
    text-align: center;
    padding: 0 2px;
    flex: none;
  }
  .toolbar :global(.btn.small) {
    flex: none;
    background: transparent;
    border-color: transparent;
    color: var(--c-text);
  }
  .toolbar :global(.btn.small:hover) {
    background: var(--c-hover);
  }
</style>
