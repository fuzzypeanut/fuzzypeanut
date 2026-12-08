<script lang="ts">
  import { onMount } from 'svelte';
  import type { App } from './state.svelte';
  import { Geometry } from '../render/geometry';
  import { GridRenderer, readTheme, fontFor, type Theme } from '../render/renderer';
  import { CondFormatter, validationAt, isValid, describeRule } from '../model/rules';
  import { isError, normRect, type Rect } from '../engine/types';
  import { chartData } from '../model/chartdata';
  import ChartView from './ChartView.svelte';
  import AssistPopup from './AssistPopup.svelte';
  import { getAssist } from './assist';
  import { gridKey } from './keys';
  import { cellMenu, headerMenu } from './menus';

  let { app }: { app: App } = $props();

  let scroller: HTMLDivElement;
  let canvas: HTMLCanvasElement = $state()!;
  let input: HTMLTextAreaElement;
  let width = $state(800);
  let height = $state(600);
  let scrollX = $state(0);
  let scrollY = $state(0);
  let dash = $state(0);
  let fillPreview = $state<Rect | null>(null);
  let guide = $state<{ axis: 'row' | 'col'; pos: number } | null>(null);
  let tip = $state<{ x: number; y: number; title?: string; text: string } | null>(null);
  let assistIndex = $state(0);
  let chartDrag = $state<{ id: string; x: number; y: number; w: number; h: number } | null>(null);
  let addCount = $state(1000);
  let renderer: GridRenderer | null = null;
  let theme: Theme | null = null;
  let themeKey = '';
  let cf = new CondFormatter(app.wb);
  let cfWb = app.wb;
  let pointCursor: { row: number; col: number; anchor: { row: number; col: number } } | null = null;
  let pasteValues = false;

  const geo = $derived.by(() => {
    void app.version;
    return new Geometry(app.sheet, app.zoom, scrollX, scrollY, width, height);
  });

  const editing = $derived(!!app.editor && app.editor.sheetId === app.sheetId && app.editor.origin === 'cell');
  const assist = $derived(app.editor ? getAssist(app.editor.text, app.editor.caret) : null);

  // ------------------------------------------------------------ drawing

  let raf = 0;
  function schedule() {
    if (!raf) raf = requestAnimationFrame(draw);
  }
  function draw() {
    raf = 0;
    if (!renderer) return;
    if (themeKey !== app.theme || !theme) {
      theme = readTheme(canvas);
      themeKey = app.theme;
    }
    if (cfWb !== app.wb) {
      cf = new CondFormatter(app.wb);
      cfWb = app.wb;
    }
    cf.reset(app.version);
    const sid = app.sheetId;
    renderer.draw({
      wb: app.wb,
      sheet: app.sheet,
      geo,
      dpr: window.devicePixelRatio || 1,
      theme,
      cf,
      selection: app.sel,
      editing,
      highlights: [
        ...app.editorRefs().filter(h=>h.sheetId===sid),
        ...app.peers.filter(peer=>peer.sheetId===sid).map(peer=>({
          rect:peer.range??{r1:peer.row,r2:peer.row,c1:peer.col,c2:peer.col},
          color:peer.user.color??'#9334e6',
        })),
      ],
      copyRect: app.clip && app.clip.sheetId === sid ? app.copyRect : null,
      dashOffset: dash,
      fillPreview,
      showFormulas: app.showFormulas,
      showGridlines: app.showGridlines,
      findMatch: app.findMatch && app.findMatch.sheetId === sid ? app.findMatch : null,
    });
  }

  $effect(() => {
    void app.version;
    void geo;
    $state.snapshot(app.sel);
    void app.editor?.text;
    void app.copyRect;
    void dash;
    void fillPreview;
    void app.showFormulas;
    void app.theme;
    void app.findMatch;
    void app.peers;
    schedule();
  });

  // marching ants while something is on the clipboard
  $effect(() => {
    if (!app.copyRect) return;
    const t = setInterval(() => (dash = (dash + 1) % 14), 60);
    return () => clearInterval(t);
  });

  // keep the active cell visible
  $effect(() => {
    void app.scrollTick;
    const target = app.sel.focus;
    queueMicrotask(() => {
      if (!scroller) return;
      const g = new Geometry(app.sheet, app.zoom, scroller.scrollLeft, scroller.scrollTop, width, height);
      const p = g.scrollToShow(target.row, target.col);
      if (Math.abs(p.x - scroller.scrollLeft) > 0.5) scroller.scrollLeft = p.x;
      if (Math.abs(p.y - scroller.scrollTop) > 0.5) scroller.scrollTop = p.y;
    });
  });

  // keep the hidden/visible editor textarea in sync with the editor state
  $effect(() => {
    const ed = app.editor;
    if (!input) return;
    if (!ed) {
      if (input.value) input.value = '';
      return;
    }
    if (input.value !== ed.text) {
      input.value = ed.text;
      input.setSelectionRange(ed.caret, ed.caret);
    }
    if (ed.origin === 'cell' && document.activeElement !== input && !app.dialog) input.focus({ preventScroll: true });
  });

  $effect(() => {
    void assist?.suggestions.length;
    assistIndex = 0;
  });

  onMount(() => {
    renderer = new GridRenderer(canvas);
    const ro = new ResizeObserver(() => {
      width = scroller.clientWidth;
      height = scroller.clientHeight;
      schedule();
    });
    ro.observe(scroller);
    const appearance = new MutationObserver(()=>{
      theme = null;
      schedule();
    });
    appearance.observe(document.documentElement,{attributes:true,attributeFilter:['data-theme']});
    app.focusGrid = () => input?.focus({ preventScroll: true });
    input.focus({ preventScroll: true });
    const volatile = setInterval(() => {
      if (app.wb.engine.formulaCount()) {
        app.wb.engine.recalcVolatile();
        app.version++;
      }
    }, 60_000);
    return () => {
      ro.disconnect();
      appearance.disconnect();
      if (raf) cancelAnimationFrame(raf);
      clearInterval(volatile);
    };
  });

  function onScroll() {
    scrollX = scroller.scrollLeft;
    scrollY = scroller.scrollTop;
    tip = null;
  }

  // ------------------------------------------------------------ geometry helpers

  function local(e: MouseEvent) {
    const r = canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  function cellRect(row: number, col: number) {
    const m = app.sheet.mergeAt(row, col);
    return geo.rectXY(m ?? { r1: row, c1: col, r2: row, c2: col });
  }

  const editorBox = $derived.by(() => {
    const ed = app.editor;
    const pos = ed && ed.sheetId === app.sheetId ? { row: ed.row, col: ed.col } : app.sel.active;
    void app.version;
    const rc = cellRect(pos.row, pos.col);
    const st = app.sheet.get(pos.row, pos.col)?.s;
    return { ...rc, font: fontFor(st, app.zoom), align: st?.halign ?? 'left', fill: st?.fill, color: st?.color };
  });

  function clampHit(x: number, y: number) {
    const cx = Math.max(geo.hw + 1, Math.min(width - 2, x));
    const cy = Math.max(geo.hh + 1, Math.min(height - 2, y));
    return { row: geo.rowAt(cy), col: geo.colAt(cx) };
  }

  function fillHandle(): { x: number; y: number } | null {
    const r = app.primary;
    const d = app.sheet.meta.dims;
    const rc = geo.rectXY({ r1: Math.min(r.r2, d.rows - 1), c1: Math.min(r.c2, d.cols - 1), r2: Math.min(r.r2, d.rows - 1), c2: Math.min(r.c2, d.cols - 1) });
    return { x: rc.x + rc.w, y: rc.y + rc.h };
  }

  // ------------------------------------------------------------ auto-scroll during drags

  let autoTimer: ReturnType<typeof setInterval> | null = null;
  let lastMove: { x: number; y: number } | null = null;
  let moveFn: ((x: number, y: number) => void) | null = null;

  function startAuto() {
    if (autoTimer) return;
    autoTimer = setInterval(() => {
      if (!lastMove || !moveFn) return;
      const { x, y } = lastMove;
      let dx = 0, dy = 0;
      if (x < geo.hw + geo.fw) dx = -20;
      else if (x > width) dx = 20;
      if (y < geo.hh + geo.fh) dy = -20;
      else if (y > height) dy = 20;
      if (dx || dy) {
        scroller.scrollLeft += dx;
        scroller.scrollTop += dy;
        moveFn(x, y);
      }
    }, 40);
  }
  function stopAuto() {
    if (autoTimer) clearInterval(autoTimer);
    autoTimer = null;
    lastMove = null;
    moveFn = null;
  }

  function track(e: PointerEvent, move: (x: number, y: number) => void, up: (x: number, y: number) => void) {
    canvas.setPointerCapture(e.pointerId);
    moveFn = move;
    const onMove = (ev: PointerEvent) => {
      const p = local(ev);
      lastMove = p;
      move(p.x, p.y);
      startAuto();
    };
    const onUp = (ev: PointerEvent) => {
      canvas.removeEventListener('pointermove', onMove);
      canvas.removeEventListener('pointerup', onUp);
      canvas.removeEventListener('pointercancel', onUp);
      stopAuto();
      const p = local(ev);
      up(p.x, p.y);
    };
    canvas.addEventListener('pointermove', onMove);
    canvas.addEventListener('pointerup', onUp);
    canvas.addEventListener('pointercancel', onUp);
  }

  // ------------------------------------------------------------ pointer input

  function onPointerDown(e: PointerEvent) {
    if (e.button !== 0) return;
    const { x, y } = local(e);
    const hit = geo.hit(x, y);
    app.selectedChart = null;
    tip = null;
    const pointing = app.editor && app.canPoint();

    if (hit.area === 'cell' && pointing) {
      e.preventDefault();
      const start = { row: hit.row, col: hit.col };
      app.insertRef({ r1: start.row, c1: start.col, r2: start.row, c2: start.col }, app.sheetId);
      track(e, (mx, my) => {
        const h = clampHit(mx, my);
        app.insertRef(normRect({ r1: start.row, c1: start.col, r2: h.row, c2: h.col }), app.sheetId);
      }, () => refocusEditor());
      return;
    }
    if (app.editor && !app.commitEdit('none')) return;

    // fill handle
    const fh = fillHandle();
    if (fh && hit.area !== 'colHeader' && hit.area !== 'rowHeader' && Math.abs(x - fh.x) <= 5 && Math.abs(y - fh.y) <= 5 && !app.readOnly) {
      e.preventDefault();
      const src = app.primary;
      track(e, (mx, my) => {
        const h = clampHit(mx, my);
        const down = h.row > src.r2 ? h.row - src.r2 : h.row < src.r1 ? src.r1 - h.row : 0;
        const right = h.col > src.c2 ? h.col - src.c2 : h.col < src.c1 ? src.c1 - h.col : 0;
        if (!down && !right) fillPreview = null;
        else if (down >= right) fillPreview = { ...src, r1: Math.min(src.r1, h.row), r2: Math.max(src.r2, h.row) };
        else fillPreview = { ...src, c1: Math.min(src.c1, h.col), c2: Math.max(src.c2, h.col) };
      }, () => {
        const dest = fillPreview;
        fillPreview = null;
        if (dest) app.fill(dest);
        app.focusGrid();
      });
      return;
    }

    if (hit.area === 'corner') {
      app.selectAll();
    } else if (hit.area === 'colHeader' || hit.area === 'rowHeader') {
      const axis = hit.area === 'colHeader' ? 'col' : 'row';
      const index = axis === 'col' ? (hit as { col: number }).col : (hit as { row: number }).row;
      const resize = (hit as { resize?: number }).resize;
      if (resize !== undefined && !app.readOnly) {
        e.preventDefault();
        const start = axis === 'col' ? geo.colX(resize) : geo.rowY(resize);
        const hiddenEdge = (axis === 'col' ? app.sheet.cols.size(resize) : app.sheet.rows.size(resize)) === 0;
        if (hiddenEdge) {
          app.unhideAt(axis, resize);
          return;
        }
        guide = { axis, pos: axis === 'col' ? x : y };
        track(e, (mx, my) => (guide = { axis, pos: Math.max(start + 4, axis === 'col' ? mx : my) }), (mx, my) => {
          guide = null;
          const size = ((axis === 'col' ? mx : my) - start) / app.zoom;
          app.resize(axis, app.selectedIndices(axis, resize), Math.max(4, size));
          app.focusGrid();
        });
        return;
      }
      if (axis === 'col') {
        const anchor = e.shiftKey ? app.sel.active.col : index;
        app.selectColumns(anchor, index, e.ctrlKey || e.metaKey);
        track(e, (mx, my) => app.selectColumns(anchor, clampHit(mx, my).col, false), () => app.focusGrid());
      } else {
        const anchor = e.shiftKey ? app.sel.active.row : index;
        app.selectRows(anchor, index, e.ctrlKey || e.metaKey);
        track(e, (mx, my) => app.selectRows(anchor, clampHit(mx, my).row, false), () => app.focusGrid());
      }
    } else if (hit.area === 'cell') {
      const s = app.sheet;
      const f = s.meta.filter;
      const rc = cellRect(hit.row, hit.col);
      if (f && hit.row === f.rect.r1 && hit.col >= f.rect.c1 && hit.col <= f.rect.c2 && x >= rc.x + rc.w - 20 * app.zoom) {
        app.selectCell(hit.row, hit.col);
        const r = canvas.getBoundingClientRect();
        app.filterMenu = { col: hit.col, x: r.left + rc.x + rc.w - 260, y: r.top + rc.y + rc.h };
        return;
      }
      const rule = s.meta.validations.length ? validationAt(s, hit.row, hit.col) : undefined;
      if (rule?.type === 'checkbox' && !e.shiftKey) {
        app.selectCell(hit.row, hit.col);
        app.toggleCheckbox(hit.row, hit.col);
        app.focusGrid();
        return;
      }
      if (rule && (rule.type === 'list' || rule.type === 'listRange') && rule.showDropdown !== false && x >= rc.x + rc.w - 16 * app.zoom) {
        app.selectCell(hit.row, hit.col);
        const r = canvas.getBoundingClientRect();
        app.openDropdown(hit.row, hit.col, r.left + rc.x, r.top + rc.y + rc.h);
        return;
      }
      if (e.shiftKey) app.selectCell(hit.row, hit.col, true);
      else app.selectCell(hit.row, hit.col, false, e.ctrlKey || e.metaKey);
      track(e, (mx, my) => {
        const h = clampHit(mx, my);
        app.selectCell(h.row, h.col, true);
      }, () => app.focusGrid());
    }
    app.focusGrid();
  }

  function refocusEditor() {
    if (app.editor?.origin === 'bar') document.querySelector<HTMLTextAreaElement>('[data-testid="formula-input"]')?.focus();
    else input.focus({ preventScroll: true });
  }

  function onDblClick(e: MouseEvent) {
    const { x, y } = local(e);
    const fh = fillHandle();
    if (fh && Math.abs(x - fh.x) <= 6 && Math.abs(y - fh.y) <= 6) {
      app.fillToData();
      return;
    }
    const hit = geo.hit(x, y);
    if ((hit.area === 'colHeader' || hit.area === 'rowHeader') && hit.resize !== undefined) {
      const axis = hit.area === 'colHeader' ? 'col' : 'row';
      app.autoFit(axis, app.selectedIndices(axis, hit.resize));
      return;
    }
    if (hit.area === 'cell' && !app.editor) {
      const rule = validationAt(app.sheet, hit.row, hit.col);
      if (rule?.type === 'checkbox') return;
      app.startEdit();
    }
  }

  function onContextMenu(e: MouseEvent) {
    e.preventDefault();
    const { x, y } = local(e);
    const hit = geo.hit(x, y);
    if (app.editor) app.commitEdit('none');
    if (hit.area === 'cell') {
      const inside = app.sel.ranges.some((r) => hit.row >= r.r1 && hit.row <= r.r2 && hit.col >= r.c1 && hit.col <= r.c2);
      if (!inside) app.selectCell(hit.row, hit.col);
      app.menu = { x: e.clientX, y: e.clientY, items: cellMenu(app) };
    } else if (hit.area === 'colHeader' || hit.area === 'rowHeader') {
      const axis = hit.area === 'colHeader' ? 'col' : 'row';
      const i = hit.area === 'colHeader' ? hit.col : hit.row;
      const d = app.sheet.meta.dims;
      const inside = app.sel.ranges.some((r) => (axis === 'col' ? i >= r.c1 && i <= r.c2 && r.r1 === 0 && r.r2 >= d.rows - 1 : i >= r.r1 && i <= r.r2 && r.c1 === 0 && r.c2 >= d.cols - 1));
      if (!inside) {
        if (axis === 'col') app.selectColumns(i, i);
        else app.selectRows(i, i);
      }
      app.menu = { x: e.clientX, y: e.clientY, items: headerMenu(app, axis, i) };
    }
  }

  function onHover(e: PointerEvent) {
    if (e.buttons) return;
    const { x, y } = local(e);
    const hit = geo.hit(x, y);
    const fh = fillHandle();
    let cursor = 'cell';
    if (fh && Math.abs(x - fh.x) <= 5 && Math.abs(y - fh.y) <= 5) cursor = 'crosshair';
    else if (hit.area === 'colHeader') cursor = hit.resize !== undefined ? 'col-resize' : 'default';
    else if (hit.area === 'rowHeader') cursor = hit.resize !== undefined ? 'row-resize' : 'default';
    else if (hit.area === 'corner' || hit.area === 'none') cursor = 'default';
    canvas.style.cursor = cursor;
    if (hit.area !== 'cell') {
      tip = null;
      return;
    }
    const s = app.sheet;
    const cell = s.get(hit.row, hit.col);
    const rc = cellRect(hit.row, hit.col);
    const at = { x: rc.x + rc.w + 4, y: rc.y };
    const thread = s.meta.comments.find((t) => !t.resolved && t.row === hit.row && t.col === hit.col);
    const v = app.wb.value(s.id, hit.row, hit.col);
    if (thread) tip = { ...at, title: thread.messages[0]?.author, text: thread.messages.map((m) => m.text).join('\n—\n') };
    else if (cell?.note) tip = { ...at, text: cell.note };
    else if (isError(v) && v.message && !app.editor) tip = { ...at, title: 'Error', text: v.message };
    else {
      const rule = s.meta.validations.length && cell ? validationAt(s, hit.row, hit.col) : undefined;
      if (rule && !isValid(app.wb, s, rule, hit.row, hit.col, v, app.wb.displayText(s.id, hit.row, hit.col))) tip = { ...at, title: 'Invalid', text: rule.help || describeRule(rule) };
      else tip = null;
    }
  }

  function onWheel(e: WheelEvent) {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      app.setZoom(app.zoom * (e.deltaY < 0 ? 1.1 : 1 / 1.1));
    }
  }

  // ------------------------------------------------------------ keyboard

  function acceptSuggestion(name: string) {
    const ed = app.editor;
    if (!ed || !assist) return;
    const text = ed.text.slice(0, assist.prefixStart) + name + '(' + ed.text.slice(ed.caret);
    const caret = assist.prefixStart + name.length + 1;
    app.setEditText(text, caret);
    input.value = text;
    input.setSelectionRange(caret, caret);
  }

  function onKeyDown(e: KeyboardEvent) {
    const ed = app.editor;
    if (!ed) {
      if (e.key === 'Delete' || e.key === 'Backspace') {
        if (app.selectedChart) {
          app.deleteChart(app.selectedChart);
          e.preventDefault();
          return;
        }
      }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'v') {
        pasteValues = true;
        return; // let the paste event fire
      }
      const rows = Math.max(1, Math.floor((height - geo.hh - geo.fh) / (21 * app.zoom)) - 1);
      if (gridKey(app, e, rows)) e.preventDefault();
      return;
    }
    if (ed.origin !== 'cell') return;
    if (assist?.suggestions.length) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const n = assist.suggestions.length;
        assistIndex = (assistIndex + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
        return;
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.altKey && !e.ctrlKey)) {
        e.preventDefault();
        acceptSuggestion(assist.suggestions[assistIndex].name);
        return;
      }
    }
    switch (e.key) {
      case 'Enter':
        e.preventDefault();
        if (e.altKey) {
          const s = input.selectionStart, t = input.value;
          const text = t.slice(0, s) + '\n' + t.slice(input.selectionEnd);
          app.setEditText(text, s + 1);
          input.value = text;
          input.setSelectionRange(s + 1, s + 1);
        } else if (e.ctrlKey || e.metaKey) app.commitEdit('none', true);
        else app.commitEdit(e.shiftKey ? 'up' : 'down');
        pointCursor = null;
        return;
      case 'Tab':
        e.preventDefault();
        app.commitEdit(e.shiftKey ? 'left' : 'right');
        pointCursor = null;
        return;
      case 'Escape':
        e.preventDefault();
        app.cancelEdit();
        pointCursor = null;
        return;
      case 'F4':
        e.preventDefault();
        app.toggleAbsolute();
        return;
      case 'ArrowUp':
      case 'ArrowDown':
      case 'ArrowLeft':
      case 'ArrowRight': {
        const dr = e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : 0;
        const dc = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
        if (app.canPoint()) {
          e.preventDefault();
          if (!pointCursor || !ed.point) pointCursor = { row: ed.row, col: ed.col, anchor: { row: ed.row, col: ed.col } };
          const pc = pointCursor;
          pc.row = Math.max(0, pc.row + dr);
          pc.col = Math.max(0, pc.col + dc);
          if (!e.shiftKey) pc.anchor = { row: pc.row, col: pc.col };
          app.insertRef(normRect({ r1: pc.anchor.row, c1: pc.anchor.col, r2: pc.row, c2: pc.col }), app.sheetId);
          return;
        }
        if (ed.quick && !ed.text.startsWith('=')) {
          e.preventDefault();
          if (app.commitEdit('none')) app.move(dr, dc);
        }
        return;
      }
    }
  }

  function onInput() {
    if (!app.editor) {
      const v = input.value;
      if (!v) return;
      app.startEdit(v);
      if (!app.editor) input.value = '';
      return;
    }
    app.setEditText(input.value, input.selectionStart);
    pointCursor = null;
  }

  function onCaret() {
    if (app.editor && app.editor.caret !== input.selectionStart) app.editor.caret = input.selectionStart;
  }

  function onCompositionStart() {
    if (!app.editor) app.startEdit('');
  }

  // ------------------------------------------------------------ clipboard events

  function onCopy(e: ClipboardEvent, cut: boolean) {
    if (app.editor) return; // normal text copy inside the editor
    e.preventDefault();
    const clip = app.copy(cut);
    if (!clip || !e.clipboardData) return;
    e.clipboardData.setData('text/plain', clip.text);
    e.clipboardData.setData('text/html', clip.html);
  }

  function onPaste(e: ClipboardEvent) {
    if (app.editor) return;
    e.preventDefault();
    const text = e.clipboardData?.getData('text/plain') ?? '';
    const html = e.clipboardData?.getData('text/html') ?? '';
    app.pasteData(text, html, pasteValues ? 'values' : 'all');
    pasteValues = false;
  }

  // ------------------------------------------------------------ charts

  const charts = $derived.by(() => {
    void app.version;
    return app.sheet.meta.charts.map((c) => ({ chart: c, data: chartData(app.wb, app.sheetId, c) }));
  });

  function chartPointer(e: PointerEvent, id: string, mode: 'move' | 'resize') {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    if (app.editor) app.commitEdit('none');
    app.selectedChart = id;
    const c = app.sheet.meta.charts.find((x) => x.id === id);
    if (!c || app.readOnly) return;
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    const sx = e.clientX, sy = e.clientY;
    chartDrag = { id, x: c.x, y: c.y, w: c.w, h: c.h };
    const move = (ev: PointerEvent) => {
      const dx = (ev.clientX - sx) / app.zoom, dy = (ev.clientY - sy) / app.zoom;
      chartDrag = mode === 'move' ? { id, x: Math.max(0, c.x + dx), y: Math.max(0, c.y + dy), w: c.w, h: c.h } : { id, x: c.x, y: c.y, w: Math.max(160, c.w + dx), h: Math.max(120, c.h + dy) };
    };
    const up = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      const d = chartDrag;
      chartDrag = null;
      if (d && (d.x !== c.x || d.y !== c.y || d.w !== c.w || d.h !== c.h))
        app.updateChart(id, { x: Math.round(d.x), y: Math.round(d.y), w: Math.round(d.w), h: Math.round(d.h) }, mode === 'move' ? 'Move chart' : 'Resize chart');
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
  }

  function chartKey(e: KeyboardEvent, id: string) {
    if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      app.deleteChart(id);
      app.focusGrid();
    }
  }

  function forwardWheel(e: WheelEvent) {
    if (e.ctrlKey || e.metaKey) return onWheel(e);
    scroller.scrollLeft += e.deltaX;
    scroller.scrollTop += e.deltaY;
  }

  const footer = $derived.by(() => {
    const d = app.sheet.meta.dims;
    const y = geo.rowY(d.rows - 1) + geo.rowH(d.rows - 1);
    return y < height ? y : null;
  });
</script>

<div class="grid-host" data-testid="grid">
  <div class="scroller" bind:this={scroller} onscroll={onScroll}>
    <div class="spacer" style="width:{geo.contentWidth()}px;height:{geo.contentHeight()}px">
      <canvas
        bind:this={canvas}
        style="width:{width}px;height:{height}px"
        data-testid="grid-canvas"
        onpointerdown={onPointerDown}
        onpointermove={onHover}
        onpointerleave={() => (tip = null)}
        ondblclick={onDblClick}
        oncontextmenu={onContextMenu}
        onwheel={onWheel}
      ></canvas>
    </div>
  </div>

  <div class="overlay" style="clip-path: inset({geo.hh}px 0 0 {geo.hw}px)" onwheel={forwardWheel}>
    {#each charts as { chart, data } (chart.id)}
      {@const d = chartDrag?.id === chart.id ? chartDrag : chart}
      <div
        class="chart"
        class:selected={app.selectedChart === chart.id}
        style="left:{geo.hw + d.x * app.zoom - scrollX}px;top:{geo.hh + d.y * app.zoom - scrollY}px;width:{d.w * app.zoom}px;height:{d.h * app.zoom}px"
        role="figure"
        tabindex="0"
        aria-label={chart.title || 'Chart'}
        data-testid="chart"
        onpointerdown={(e) => chartPointer(e, chart.id, 'move')}
        ondblclick={() => { app.selectedChart = chart.id; app.panel = 'chart'; }}
        onkeydown={(e) => chartKey(e, chart.id)}
      >
        <ChartView chart={{ ...chart, w: d.w, h: d.h }} {data} />
        {#if app.selectedChart === chart.id}
          <button class="chart-edit" onpointerdown={(e) => e.stopPropagation()} onclick={() => (app.panel = 'chart')}>Edit chart</button>
          <span class="resize" role="presentation" onpointerdown={(e) => chartPointer(e, chart.id, 'resize')}></span>
        {/if}
      </div>
    {/each}

    {#if footer !== null && !app.readOnly}
      <div class="footer" style="top:{footer + 12}px;left:{geo.hw + 12}px">
        <button class="btn" onclick={() => app.addRows(Math.max(1, Math.min(100000, addCount || 1000)))}>Add</button>
        <input class="text" type="number" min="1" max="100000" bind:value={addCount} aria-label="Rows to add" />
        <span>more rows at bottom</span>
      </div>
    {/if}
  </div>

  <textarea
    bind:this={input}
    class="cell-input"
    class:editing
    data-testid="cell-editor"
    aria-label="Cell editor"
    spellcheck="false"
    autocomplete="off"
    style={editing
      ? `left:${editorBox.x}px;top:${editorBox.y}px;min-width:${editorBox.w + 1}px;min-height:${editorBox.h + 1}px;font:${editorBox.font};text-align:${editorBox.align};${editorBox.fill ? `background:${editorBox.fill};` : ''}${editorBox.color ? `color:${editorBox.color};` : ''}max-width:${Math.max(editorBox.w + 1, width - editorBox.x - 8)}px`
      : `left:${editorBox.x}px;top:${editorBox.y}px;width:1px;height:1px`}
    oninput={onInput}
    onkeydown={onKeyDown}
    onkeyup={onCaret}
    onclick={onCaret}
    oncompositionstart={onCompositionStart}
    oncopy={(e) => onCopy(e, false)}
    oncut={(e) => onCopy(e, true)}
    onpaste={onPaste}
  ></textarea>

  {#if editing && assist && app.editor}
    {@const r = canvas?.getBoundingClientRect()}
    <AssistPopup {assist} index={assistIndex} x={(r?.left ?? 0) + editorBox.x} y={(r?.top ?? 0) + editorBox.y + editorBox.h + 2} onpick={acceptSuggestion} />
  {/if}

  {#if guide}
    <div class="guide {guide.axis}" style={guide.axis === 'col' ? `left:${guide.pos}px` : `top:${guide.pos}px`}></div>
  {/if}

  {#if tip}
    <div class="tip" style="left:{tip.x}px;top:{tip.y}px" role="tooltip">
      {#if tip.title}<b>{tip.title}</b>{/if}
      <div>{tip.text}</div>
    </div>
  {/if}
</div>

<style>
  .grid-host {
    position: relative;
    flex: 1;
    min-height: 0;
    overflow: hidden;
    background: var(--grid-bg);
  }
  .scroller {
    position: absolute;
    inset: 0;
    overflow: auto;
  }
  .spacer {
    position: relative;
  }
  canvas {
    position: sticky;
    top: 0;
    left: 0;
    display: block;
    touch-action: none;
  }
  .overlay {
    position: absolute;
    inset: 0 14px 14px 0;
    pointer-events: none;
    overflow: hidden;
  }
  .overlay > * {
    pointer-events: auto;
  }
  .chart {
    position: absolute;
    background: var(--grid-bg);
    border: 1px solid var(--color-border);
    cursor: move;
    outline: none;
  }
  .chart.selected {
    border: 2px solid var(--color-primary);
  }
  .chart-edit {
    position: absolute;
    top: 6px;
    right: 6px;
    font-size: var(--text-sm);
    padding: 2px var(--space-3);
    border-radius: var(--radius-sm);
    border: 1px solid var(--color-border);
    background: var(--color-bg);
    color: var(--color-primary);
    cursor: pointer;
  }
  .resize {
    position: absolute;
    right: -5px;
    bottom: -5px;
    width: 10px;
    height: 10px;
    background: var(--color-primary);
    border: 1px solid var(--color-bg);
    cursor: nwse-resize;
  }
  .footer {
    position: absolute;
    display: flex;
    align-items: center;
    gap: var(--space-3);
    font-size: var(--text-md);
    color: var(--color-text);
  }
  .footer .btn {
    height: 30px;
    padding: 0 var(--space-5);
  }
  .footer input {
    width: 90px;
  }
  .cell-input {
    position: absolute;
    z-index: 5;
    margin: 0;
    padding: 2px 3px;
    border: 2px solid var(--grid-sel-border);
    outline: none;
    resize: none;
    overflow: hidden;
    white-space: pre;
    background: var(--grid-bg);
    color: var(--grid-text);
    box-shadow: 0 2px 6px rgba(0, 0, 0, 0.2);
    opacity: 0;
    pointer-events: none;
    field-sizing: content;
    line-height: 1.25;
  }
  .cell-input.editing {
    opacity: 1;
    pointer-events: auto;
  }
  .guide {
    position: absolute;
    background: var(--color-primary);
    pointer-events: none;
    z-index: 6;
  }
  .guide.col {
    top: 0;
    bottom: 0;
    width: 2px;
  }
  .guide.row {
    left: 0;
    right: 0;
    height: 2px;
  }
  .tip {
    position: absolute;
    z-index: 7;
    max-width: 260px;
    padding: var(--space-3);
    background: var(--menu-bg);
    border-radius: var(--radius-sm);
    box-shadow: var(--shadow-2);
    font-size: var(--text-sm);
    white-space: pre-wrap;
    pointer-events: none;
  }
  .tip b {
    display: block;
    margin-bottom: 2px;
  }
</style>
