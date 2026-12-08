<script lang="ts">
  import type { Peer } from '../native/services';
  let { peers = [] }: {peers?: Peer[]} = $props();
  import { tick } from 'svelte';
  import { ed } from '../editor/store.svelte';
  import * as A from '../editor/actions';
  import * as C from '../model/commands';
  import { canvasContextMenu } from '../editor/menus';
  import { snapBox, snapPoint, type SnapContext, type SnapResult } from '../editor/snapping';
  import { connectionSite, elementBounds, lineEnds, lineFromEnds, rotatePt, unionRect, type Pt, type Rect } from '../model/geometry';
  import { createLine, createShape, createTextBox } from '../model/defaults';
  import type { ConnectorEnd, LineElement, SlideElement } from '../model/types';
  import { uid } from '../model/util';
  import SlideView from '../render/SlideView.svelte';
  import Ruler from './Ruler.svelte';

  let viewport: HTMLDivElement;
  let host: HTMLDivElement;
  let areaW = $state(800);
  let areaH = $state(500);
  // Breathing room around the slide; tighter on small screens.
  const PAD = $derived(areaW < 520 ? 14 : 48);
  let scroll = $state({ x: 0, y: 0 });

  const W = $derived(ed.doc.size.w);
  const H = $derived(ed.doc.size.h);
  const fit = $derived(Math.max(0.05, Math.min((areaW - PAD * 2) / W, (areaH - PAD * 2) / H)));
  const z = $derived(ed.zoom ?? fit);
  $effect(() => {
    ed.effectiveZoom = z;
  });
  const stageW = $derived(Math.max(areaW, W * z + PAD * 2));
  const stageH = $derived(Math.max(areaH, H * z + PAD * 2));
  const hostX = $derived(Math.max(PAD, (stageW - W * z) / 2));
  const hostY = $derived(Math.max(PAD, (stageH - H * z) / 2));

  const slide = $derived(ed.mode === 'slides' ? ed.slide : null);
  const target = $derived(ed.mode === 'master' ? ed.masterTarget : null);
  const elements = $derived(ed.elements);
  const selected = $derived(ed.selected);

  // Transient visuals
  let marquee = $state<Rect | null>(null);
  let snapLines = $state<SnapResult['lines']>([]);
  let preview = $state<{ kind: 'rect' | 'line'; a: Pt; b: Pt } | null>(null);
  let guidePreview = $state<{ axis: 'x' | 'y'; pos: number } | null>(null);
  let sitesFor = $state<string | null>(null);

  /* --------------------------------------------------------- helpers */

  function toSlide(e: { clientX: number; clientY: number }): Pt {
    const r = host.getBoundingClientRect();
    return { x: (e.clientX - r.left) / z, y: (e.clientY - r.top) / z };
  }

  function snapCtx(exclude: string[]): SnapContext {
    return {
      slideW: W,
      slideH: H,
      others: ed.ui.smartGuides ? elements.filter((e) => !exclude.includes(e.id) && e.type !== 'line').map(elementBounds) : [],
      guidesX: ed.ui.guides ? ed.doc.guides.x : [],
      guidesY: ed.ui.guides ? ed.doc.guides.y : [],
      smart: ed.ui.smartGuides,
      grid: ed.ui.snapGrid ? ed.ui.gridSize : null,
      threshold: 6 / z,
    };
  }

  function elementAt(target: EventTarget | null): HTMLElement | null {
    const t = target as HTMLElement | null;
    if (!t || t.closest('.fp-decor')) return null;
    const el = t.closest<HTMLElement>('[data-eid]');
    return el && host.contains(el) ? el : null;
  }

  type Op =
    | { kind: 'move'; start: Pt; orig: Map<string, { x: number; y: number }>; box: Rect; key: string; moved: boolean; ids: string[] }
    | { kind: 'resize'; handle: string; start: Pt; orig: Map<string, SlideElement>; box: Rect; key: string; single: boolean }
    | { kind: 'rotate'; orig: Map<string, SlideElement>; center: Pt; startAngle: number; key: string }
    | { kind: 'lineEnd'; id: string; end: 0 | 1; key: string }
    | { kind: 'crop'; handle: string; orig: SlideElement; key: string; start: Pt }
    | { kind: 'pan'; orig: SlideElement; key: string; start: Pt }
    | { kind: 'marquee'; start: Pt; additive: string[] }
    | { kind: 'draw'; start: Pt; startAttach: ConnectorEnd | null }
    | { kind: 'guide'; axis: 'x' | 'y'; index: number };

  let op: Op | null = null;

  function begin(o: Op, e: PointerEvent) {
    op = o;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp, { once: true });
  }

  /* -------------------------------------------------------- pointer */

  function onPointerDown(e: PointerEvent) {
    ed.focusArea = 'canvas';
    if (e.button === 1) return;
    const t = e.target as HTMLElement;
    if (ed.textRoot && ed.textRoot.contains(t)) return;
    if (t.closest('.ruler')) return;
    const p = toSlide(e);
    const handle = t.closest<HTMLElement>('[data-handle]');
    if (handle && e.button === 0) {
      e.preventDefault();
      startHandle(handle.dataset.handle!, p, e);
      return;
    }
    const guide = t.closest<HTMLElement>('[data-guide]');
    if (guide && e.button === 0) {
      e.preventDefault();
      begin({ kind: 'guide', axis: guide.dataset.guide as 'x' | 'y', index: Number(guide.dataset.index) }, e);
      return;
    }
    if (ed.tool.kind !== 'select' && e.button === 0) {
      e.preventDefault();
      ed.endEdit();
      startDraw(p, e);
      return;
    }
    const elNode = elementAt(t);
    if (elNode) {
      const id = elNode.dataset.eid!;
      if (ed.editing?.id === id) return;
      if (e.button === 2) {
        if (!ed.selection.includes(id)) ed.select([id]);
        return;
      }
      e.preventDefault();
      if (ed.cropping === id) {
        const orig = elements.find((x) => x.id === id)!;
        begin({ kind: 'pan', orig, key: uid('op'), start: p }, e);
        return;
      }
      if (ed.editing) ed.endEdit();
      if (e.shiftKey || e.ctrlKey || e.metaKey) {
        ed.select([id], 'toggle');
        if (!ed.selection.includes(id)) return;
      } else if (!ed.selection.includes(id)) ed.select([id]);
      startMove(p, e);
      return;
    }
    if (e.button === 2) {
      ed.select([]);
      return;
    }
    e.preventDefault();
    if (ed.editing) ed.endEdit();
    ed.cropping = null;
    const additive = e.shiftKey || e.ctrlKey || e.metaKey ? [...ed.selection] : [];
    if (!additive.length) ed.select([]);
    viewport.focus({ preventScroll: true });
    begin({ kind: 'marquee', start: p, additive }, e);
  }

  function startMove(p: Pt, e: PointerEvent) {
    const movable = ed.selected.filter((x) => !x.locked);
    if (!movable.length) return;
    const orig = new Map(movable.map((x) => [x.id, { x: x.x, y: x.y }]));
    begin({ kind: 'move', start: p, orig, box: unionRect(movable.map(elementBounds))!, key: uid('op'), moved: false, ids: movable.map((x) => x.id) }, e);
  }

  function startHandle(h: string, p: Pt, e: PointerEvent) {
    const sel = ed.selected;
    if (h === 'rotate') {
      const box = unionRect(sel.map(elementBounds))!;
      const center = sel.length === 1 ? { x: sel[0].x + sel[0].w / 2, y: sel[0].y + sel[0].h / 2 } : { x: box.x + box.w / 2, y: box.y + box.h / 2 };
      begin({ kind: 'rotate', orig: new Map(sel.map((x) => [x.id, x])), center, startAngle: Math.atan2(p.y - center.y, p.x - center.x), key: uid('op') }, e);
    } else if (h === 'end0' || h === 'end1') {
      begin({ kind: 'lineEnd', id: sel[0].id, end: h === 'end0' ? 0 : 1, key: uid('op') }, e);
    } else if (h.startsWith('crop-')) {
      begin({ kind: 'crop', handle: h.slice(5), orig: sel[0], key: uid('op'), start: p }, e);
    } else {
      const single = sel.length === 1;
      const box = single ? { x: sel[0].x, y: sel[0].y, w: sel[0].w, h: sel[0].h } : unionRect(sel.map((x) => ({ x: x.x, y: x.y, w: x.w, h: x.h })))!;
      begin({ kind: 'resize', handle: h, start: p, orig: new Map(sel.map((x) => [x.id, x])), box, key: uid('op'), single }, e);
    }
  }

  function siteNear(p: Pt, exclude: string | null): ConnectorEnd | null {
    let best: { d: number; end: ConnectorEnd } | null = null;
    for (const el of elements) {
      if (el.id === exclude || el.type === 'line') continue;
      for (let s = 0; s < 4; s++) {
        const c = connectionSite(el, s);
        const d = Math.hypot(c.x - p.x, c.y - p.y);
        if (d < 12 / z && (!best || d < best.d)) best = { d, end: { elementId: el.id, site: s } };
      }
    }
    return best?.end ?? null;
  }

  function hoveredShape(p: Pt): string | null {
    for (let i = elements.length - 1; i >= 0; i--) {
      const el = elements[i];
      if (el.type === 'line') continue;
      const b = elementBounds(el);
      const m = 14 / z;
      if (p.x >= b.x - m && p.x <= b.x + b.w + m && p.y >= b.y - m && p.y <= b.y + b.h + m) return el.id;
    }
    return null;
  }

  function startDraw(p: Pt, e: PointerEvent) {
    let start = p;
    let attach: ConnectorEnd | null = null;
    if (ed.tool.kind === 'connector') {
      attach = siteNear(p, null);
      if (attach) start = connectionSite(elements.find((x) => x.id === attach!.elementId)!, attach.site);
    } else {
      const s = snapPoint(p, snapCtx([]));
      start = { x: s.x, y: s.y };
    }
    begin({ kind: 'draw', start, startAttach: attach }, e);
    preview = { kind: ed.tool.kind === 'line' || ed.tool.kind === 'connector' ? 'line' : 'rect', a: start, b: start };
  }

  function constrainAngle(a: Pt, b: Pt): Pt {
    const ang = Math.atan2(b.y - a.y, b.x - a.x);
    const snap = Math.round(ang / (Math.PI / 4)) * (Math.PI / 4);
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    return { x: a.x + Math.cos(snap) * len, y: a.y + Math.sin(snap) * len };
  }

  function onMove(e: PointerEvent) {
    if (!op) return;
    const p = toSlide(e);
    switch (op.kind) {
      case 'move': {
        let dx = p.x - op.start.x;
        let dy = p.y - op.start.y;
        if (!op.moved && Math.hypot(dx, dy) * z < 3) return;
        if (!op.moved) {
          op.moved = true;
          // Moving a connector on its own detaches it from shapes that are not moving.
          const ids = op.ids;
          const detach = elements.filter((x) => x.type === 'line' && x.connector && ids.includes(x.id) && ((x.connector.start && !ids.includes(x.connector.start.elementId)) || (x.connector.end && !ids.includes(x.connector.end.elementId))));
          if (detach.length) ed.exec('Move', C.updateElements(ed.ref, detach.map((x) => x.id), (x) => {
            if (x.type === 'line' && x.connector) {
              if (x.connector.start && !ids.includes(x.connector.start.elementId)) x.connector.start = null;
              if (x.connector.end && !ids.includes(x.connector.end.elementId)) x.connector.end = null;
            }
          }), { coalesce: op.key });
        }
        if (e.shiftKey) {
          if (Math.abs(dx) > Math.abs(dy)) dy = 0;
          else dx = 0;
        }
        const s = snapBox({ ...op.box, x: op.box.x + dx, y: op.box.y + dy }, snapCtx(op.ids));
        if (!e.shiftKey || dx) dx += s.dx;
        if (!e.shiftKey || dy) dy += s.dy;
        snapLines = s.lines;
        const geoms: Record<string, { x: number; y: number }> = {};
        for (const [id, o] of op.orig) geoms[id] = { x: Math.round((o.x + dx) * 100) / 100, y: Math.round((o.y + dy) * 100) / 100 };
        ed.exec('Move', C.setGeometry(ed.ref, geoms), { coalesce: op.key });
        break;
      }
      case 'resize':
        doResize(op, p, e);
        break;
      case 'rotate': {
        let delta = ((Math.atan2(p.y - op.center.y, p.x - op.center.x) - op.startAngle) * 180) / Math.PI;
        const single = op.orig.size === 1 ? [...op.orig.values()][0] : null;
        if (single) {
          let r = (single.rotation + delta) % 360;
          if (e.shiftKey) r = Math.round(r / 15) * 15;
          else for (const q of [0, 90, 180, 270, 360, -90, -180, -270]) if (Math.abs(r - q) < 3) r = q;
          delta = r - single.rotation;
        } else if (e.shiftKey) delta = Math.round(delta / 15) * 15;
        const geoms: Record<string, any> = {};
        for (const [id, o] of op.orig) {
          const c = rotatePt({ x: o.x + o.w / 2, y: o.y + o.h / 2 }, op.center, delta);
          if (o.type === 'line') {
            const [a, b] = lineEnds(o);
            const g = lineFromEnds(rotatePt(a, op.center, delta), rotatePt(b, op.center, delta));
            geoms[id] = g;
          } else geoms[id] = { x: c.x - o.w / 2, y: c.y - o.h / 2, rotation: Math.round((((o.rotation + delta) % 360) + 360) % 360 * 10) / 10 };
        }
        ed.exec('Rotate', C.setGeometry(ed.ref, geoms), { coalesce: op.key });
        break;
      }
      case 'lineEnd': {
        const ln = elements.find((x) => x.id === (op as any).id) as LineElement | undefined;
        if (!ln) break;
        const [a, b] = lineEnds(ln);
        let q = p;
        let attach: ConnectorEnd | null = null;
        if (ln.connector) {
          attach = siteNear(p, null);
          sitesFor = hoveredShape(p);
          if (attach) q = connectionSite(elements.find((x) => x.id === attach!.elementId)!, attach.site);
        } else {
          const s = snapPoint(p, snapCtx([ln.id]));
          q = { x: s.x, y: s.y };
          snapLines = s.lines;
        }
        const other = op.end === 0 ? b : a;
        if (e.shiftKey && !attach) q = constrainAngle(other, q);
        const g = op.end === 0 ? lineFromEnds(q, b) : lineFromEnds(a, q);
        const end = op.end;
        ed.exec('Move line end', C.updateElements(ed.ref, [ln.id], (x) => {
          Object.assign(x, g);
          if (x.type === 'line' && x.connector) x.connector[end === 0 ? 'start' : 'end'] = attach;
        }), { coalesce: op.key });
        break;
      }
      case 'crop':
        doCrop(op, p);
        break;
      case 'pan': {
        const o = op.orig;
        if (o.type !== 'image') break;
        const fw = o.w / (1 - o.crop.l - o.crop.r);
        const fh = o.h / (1 - o.crop.t - o.crop.b);
        const du = Math.max(-o.crop.r, Math.min(o.crop.l, -(p.x - op.start.x) / fw)) ;
        const dv = Math.max(-o.crop.b, Math.min(o.crop.t, -(p.y - op.start.y) / fh));
        // du>0 moves the window left over the image (less left crop)
        ed.exec('Move image in crop', C.updateElements(ed.ref, [o.id], { crop: { l: o.crop.l - du, r: o.crop.r + du, t: o.crop.t - dv, b: o.crop.b + dv } }), { coalesce: op.key });
        break;
      }
      case 'marquee': {
        const r = { x: Math.min(op.start.x, p.x), y: Math.min(op.start.y, p.y), w: Math.abs(p.x - op.start.x), h: Math.abs(p.y - op.start.y) };
        marquee = r;
        const inside = elements.filter((x) => {
          const b = elementBounds(x);
          return b.x >= r.x && b.y >= r.y && b.x + b.w <= r.x + r.w && b.y + b.h <= r.y + r.h;
        }).map((x) => x.id);
        ed.select([...op.additive, ...inside]);
        break;
      }
      case 'draw': {
        let b = p;
        if (ed.tool.kind === 'connector') {
          const att = siteNear(p, op.startAttach?.elementId ?? null);
          sitesFor = hoveredShape(p);
          if (att) b = connectionSite(elements.find((x) => x.id === att.elementId)!, att.site);
        } else if (ed.tool.kind === 'line') {
          if (e.shiftKey) b = constrainAngle(op.start, p);
          else {
            const s = snapPoint(p, snapCtx([]));
            b = { x: s.x, y: s.y };
            snapLines = s.lines;
          }
        } else {
          const s = snapPoint(p, snapCtx([]));
          b = { x: s.x, y: s.y };
          snapLines = s.lines;
          if (e.shiftKey) {
            const d = Math.max(Math.abs(b.x - op.start.x), Math.abs(b.y - op.start.y));
            b = { x: op.start.x + Math.sign(b.x - op.start.x || 1) * d, y: op.start.y + Math.sign(b.y - op.start.y || 1) * d };
          }
        }
        preview = { kind: preview?.kind ?? 'rect', a: op.start, b };
        break;
      }
      case 'guide': {
        const pos = op.axis === 'x' ? p.x : p.y;
        guidePreview = { axis: op.axis, pos: Math.round(pos) };
        break;
      }
    }
  }

  function onUp(e: PointerEvent) {
    window.removeEventListener('pointermove', onMove);
    const o = op;
    op = null;
    snapLines = [];
    marquee = null;
    sitesFor = null;
    if (!o) return;
    if (o.kind === 'draw') finishDraw(o, toSlide(e), e);
    if (o.kind === 'guide') finishGuide(o, toSlide(e));
    if (o.kind === 'resize' || o.kind === 'move') {
      for (const id of o.kind === 'move' ? o.ids : [...o.orig.keys()]) {
        ed.autoSize(id, null, o.key);
        ed.refit(id, o.key);
      }
    }
    ed.history.seal();
  }

  /* ---------------------------------------------------------- resize */

  function doResize(o: Extract<Op, { kind: 'resize' }>, p: Pt, e: PointerEvent) {
    const hx = o.handle.includes('e') ? 1 : o.handle.includes('w') ? -1 : 0;
    const hy = o.handle.includes('s') ? 1 : o.handle.includes('n') ? -1 : 0;
    const first = [...o.orig.values()][0];
    if (o.single) {
      const el = first;
      const rot = el.rotation || 0;
      const c0 = { x: el.x + el.w / 2, y: el.y + el.h / 2 };
      const lp = rotatePt(p, c0, -rot);
      const lx = lp.x - c0.x;
      const ly = lp.y - c0.y;
      const fromCenter = e.altKey;
      const ax = fromCenter ? 0 : -hx * (el.w / 2);
      const ay = fromCenter ? 0 : -hy * (el.h / 2);
      let nw = hx ? Math.max(4, (lx - ax) * hx * (fromCenter ? 2 : 1)) : el.w;
      let nh = hy ? Math.max(4, (ly - ay) * hy * (fromCenter ? 2 : 1)) : el.h;
      if (!rot && !fromCenter) {
        // snap moving edges
        const box = { x: hx < 0 ? el.x + el.w - nw : el.x, y: hy < 0 ? el.y + el.h - nh : el.y, w: nw, h: nh };
        const s = snapBox(box, snapCtx([el.id]), { x: hx ? [hx > 0 ? 'end' : 'start'] : [], y: hy ? [hy > 0 ? 'end' : 'start'] : [] });
        nw += hx * s.dx;
        nh += hy * s.dy;
        snapLines = s.lines;
      }
      const lock = (el.type === 'image' && el.lockAspect) !== e.shiftKey;
      if (lock && el.w > 0 && el.h > 0) {
        const ratio = el.w / el.h;
        if (hx && hy) {
          if (nw / el.w > nh / el.h) nh = nw / ratio;
          else nw = nh * ratio;
        } else if (hx) nh = nw / ratio;
        else if (hy) nw = nh * ratio;
      }
      const ncx = fromCenter ? 0 : hx ? ax + (hx * nw) / 2 : 0;
      const ncy = fromCenter ? 0 : hy ? ay + (hy * nh) / 2 : 0;
      const c = rotatePt({ x: c0.x + ncx, y: c0.y + ncy }, c0, rot);
      const r = (v: number) => Math.round(v * 100) / 100;
      ed.exec('Resize', C.setGeometry(ed.ref, { [el.id]: { x: r(c.x - nw / 2), y: r(c.y - nh / 2), w: r(nw), h: r(nh) } }), { coalesce: o.key });
      return;
    }
    // Multiple: scale the union box.
    const b = o.box;
    const x0 = hx < 0 ? b.x + b.w : b.x;
    const y0 = hy < 0 ? b.y + b.h : b.y;
    let sx = hx ? Math.max(0.05, ((p.x - x0) * hx) / b.w) : 1;
    let sy = hy ? Math.max(0.05, ((p.y - y0) * hy) / b.h) : 1;
    if (e.shiftKey && hx && hy) sx = sy = Math.max(sx, sy);
    const geoms: Record<string, any> = {};
    for (const [id, el] of o.orig) {
      const nx = hx < 0 ? x0 - (x0 - el.x) * sx - el.w * sx : hx > 0 ? x0 + (el.x - x0) * sx : el.x;
      const ny = hy < 0 ? y0 - (y0 - el.y) * sy - el.h * sy : hy > 0 ? y0 + (el.y - y0) * sy : el.y;
      geoms[id] = { x: hx < 0 ? x0 - (x0 - el.x - el.w) * sx - el.w * sx + 0 : nx, y: hy < 0 ? y0 - (y0 - el.y - el.h) * sy - el.h * sy : ny, w: el.w * sx, h: el.h * sy };
      if (hx < 0) geoms[id].x = x0 - (x0 - el.x) * sx;
      if (hy < 0) geoms[id].y = y0 - (y0 - el.y) * sy;
    }
    ed.exec('Resize', C.setGeometry(ed.ref, geoms), { coalesce: o.key });
  }

  function doCrop(o: Extract<Op, { kind: 'crop' }>, p: Pt) {
    const el = o.orig;
    if (el.type !== 'image') return;
    const fw = el.w / (1 - el.crop.l - el.crop.r);
    const fh = el.h / (1 - el.crop.t - el.crop.b);
    const fx = el.x - el.crop.l * fw;
    const fy = el.y - el.crop.t * fh;
    let { x, y } = el;
    let x2 = el.x + el.w;
    let y2 = el.y + el.h;
    const h = o.handle;
    const clampX = (v: number) => Math.max(fx, Math.min(fx + fw, v));
    const clampY = (v: number) => Math.max(fy, Math.min(fy + fh, v));
    const minW = Math.min(4, el.w);
    const minH = Math.min(4, el.h);
    if (h.includes('w')) x = Math.min(clampX(p.x), x2 - minW);
    if (h.includes('e')) x2 = Math.max(clampX(p.x), x + minW);
    if (h.includes('n')) y = Math.min(clampY(p.y), y2 - minH);
    if (h.includes('s')) y2 = Math.max(clampY(p.y), y + minH);
    const crop = { l: (x - fx) / fw, r: (fx + fw - x2) / fw, t: (y - fy) / fh, b: (fy + fh - y2) / fh };
    ed.exec('Crop', C.setGeometry(ed.ref, { [el.id]: { x, y, w: x2 - x, h: y2 - y, crop } }), { coalesce: o.key });
  }

  /* ------------------------------------------------------------ draw */

  function finishDraw(o: Extract<Op, { kind: 'draw' }>, p: Pt, e: PointerEvent) {
    const pv = preview;
    preview = null;
    const tool = ed.tool;
    const a = o.start;
    const b = pv?.b ?? p;
    const tiny = Math.hypot(b.x - a.x, b.y - a.y) * z < 4;
    let el: SlideElement;
    if (tool.kind === 'line' || tool.kind === 'connector') {
      const end = tiny ? { x: a.x + 160, y: a.y } : b;
      el = createLine(a.x, a.y, end.x, end.y, tool.kind === 'line' && tool.arrow ? { endArrow: 'triangle' } : tool.kind === 'connector' ? { endArrow: 'triangle' } : {});
      if (tool.kind === 'connector') {
        const endAttach = tiny ? null : siteNear(b, o.startAttach?.elementId ?? null);
        (el as LineElement).connector = { kind: tool.elbow ? 'elbow' : 'straight', start: o.startAttach, end: endAttach };
      }
    } else {
      const r = tiny ? { x: a.x, y: a.y, w: tool.kind === 'text' ? 300 : 160, h: tool.kind === 'text' ? 50 : 120 } : { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y) };
      el = tool.kind === 'text' ? createTextBox(r.x, r.y, Math.max(40, r.w), Math.max(30, r.h)) : createShape(tool.kind === 'shape' ? tool.shape : 'rect', r.x, r.y, r.w, r.h);
    }
    ed.exec('Insert', C.addElements(ed.ref, [el]));
    ed.select([el.id]);
    if (!e.ctrlKey && !e.metaKey) ed.tool = { kind: 'select' };
    if (tool.kind === 'text') ed.beginEdit(el.id);
  }

  function finishGuide(o: Extract<Op, { kind: 'guide' }>, p: Pt) {
    const pos = Math.round(o.axis === 'x' ? p.x : p.y);
    guidePreview = null;
    const limit = o.axis === 'x' ? W : H;
    const xs = [...ed.doc.guides.x];
    const ys = [...ed.doc.guides.y];
    const arr = o.axis === 'x' ? xs : ys;
    const inside = pos >= 0 && pos <= limit;
    if (o.index >= 0) {
      if (inside) arr[o.index] = pos;
      else arr.splice(o.index, 1);
    } else if (inside) arr.push(pos);
    else return;
    ed.exec(inside ? 'Move guide' : 'Remove guide', C.setGuides(xs, ys));
    if (!ed.ui.guides) ed.ui.guides = true;
  }

  function startGuideFromRuler(axis: 'x' | 'y', e: PointerEvent) {
    e.preventDefault();
    begin({ kind: 'guide', axis, index: -1 }, e);
  }

  /* --------------------------------------------------------- dblclick */

  async function onDblClick(e: MouseEvent) {
    if (ed.tool.kind !== 'select') return;
    const node = elementAt(e.target);
    if (!node) return;
    const id = node.dataset.eid!;
    const el = elements.find((x) => x.id === id);
    if (!el) return;
    if (el.type === 'shape') {
      ed.beginEdit(id);
      await tick();
      await tick();
      placeCaret(e.clientX, e.clientY);
    } else if (el.type === 'table') {
      const td = (e.target as HTMLElement).closest<HTMLElement>('td[data-cell]');
      const [r, c] = (td?.dataset.cell ?? '0,0').split(',').map(Number);
      ed.beginEdit(id, [r, c]);
      await tick();
      await tick();
      placeCaret(e.clientX, e.clientY);
    } else if (el.type === 'image') ed.cropping = id;
    else if (el.type === 'chart') ed.dialog = { kind: 'chartData', data: { id } };
  }

  function placeCaret(x: number, y: number) {
    const root = ed.textRoot;
    if (!root) return;
    const d = document as any;
    let range: Range | null = null;
    if (d.caretRangeFromPoint) range = d.caretRangeFromPoint(x, y);
    else if (d.caretPositionFromPoint) {
      const pos = d.caretPositionFromPoint(x, y);
      if (pos) {
        range = document.createRange();
        range.setStart(pos.offsetNode, pos.offset);
      }
    }
    if (range && root.contains(range.startContainer)) {
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
      ed.updateTextRange();
    }
  }

  function onContextMenu(e: MouseEvent) {
    if (ed.textRoot && ed.textRoot.contains(e.target as Node)) return; // native menu for spelling
    e.preventDefault();
    const td = (e.target as HTMLElement).closest<HTMLElement>('td[data-cell]');
    const cell = td ? (td.dataset.cell!.split(',').map(Number) as [number, number]) : ed.editing?.cell ?? null;
    ed.openMenu(e.clientX, e.clientY, canvasContextMenu(cell));
  }

  function onWheel(e: WheelEvent) {
    if (!(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    const before = toSlide(e);
    A.setZoom(z * (e.deltaY < 0 ? 1.1 : 1 / 1.1));
    tick().then(() => {
      const after = toSlide(e);
      viewport.scrollLeft += (before.x - after.x) * (ed.zoom ?? z);
      viewport.scrollTop += (before.y - after.y) * (ed.zoom ?? z);
    });
  }

  async function onDrop(e: DragEvent) {
    e.preventDefault();
    const files = [...(e.dataTransfer?.files ?? [])];
    for (const f of files) {
      if (f.type.startsWith('image/')) await A.insertImageBlob(f, f.name, toSlide(e));
      else if (/\.(pptx|odp|json)$/i.test(f.name)) await A.importFile(f);
    }
  }

  const peerBoxes = $derived(peers.flatMap((peer, index) => {
    if (ed.mode !== 'slides' || peer.selection.slideId !== ed.currentSlideId) return [];
    return elements.filter(element => peer.selection.objectIds.includes(element.id)).map(element => ({
      actor: peer.actor, object: element.id, bounds: elementBounds(element),
      color: ['#b255e4', '#16815a', '#dc681c', '#1269ca'][index % 4],
    }));
  }));
  /* ---------------------------------------------------------- overlay */

  const single = $derived(selected.length === 1 ? selected[0] : null);
  const multiBox = $derived(selected.length > 1 ? unionRect(selected.map(elementBounds)) : null);
  const handles = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
  const hpos: Record<string, [number, number]> = { nw: [0, 0], n: [0.5, 0], ne: [1, 0], e: [1, 0.5], se: [1, 1], s: [0.5, 1], sw: [0, 1], w: [0, 0.5] };
  const cursorFor = (h: string, rot: number) => {
    const names = ['n', 'ne', 'e', 'se', 's', 'sw', 'w', 'nw'];
    const idx = (names.indexOf(h) + Math.round((((rot % 360) + 360) % 360) / 45)) % 8;
    return { n: 'ns-resize', s: 'ns-resize', e: 'ew-resize', w: 'ew-resize', ne: 'nesw-resize', sw: 'nesw-resize', nw: 'nwse-resize', se: 'nwse-resize' }[names[idx]];
  };
  const rulerHL = $derived.by(() => {
    const b = unionRect(selected.map(elementBounds));
    return b ? { x: [b.x, b.x + b.w] as [number, number], y: [b.y, b.y + b.h] as [number, number] } : null;
  });
  const cropFull = $derived.by(() => {
    if (!single || single.type !== 'image' || ed.cropping !== single.id) return null;
    const fw = single.w / (1 - single.crop.l - single.crop.r);
    const fh = single.h / (1 - single.crop.t - single.crop.b);
    return { x: single.x - single.crop.l * fw, y: single.y - single.crop.t * fh, w: fw, h: fh, src: ed.doc.assets[single.assetId]?.data };
  });
  const siteEl = $derived(sitesFor ? elements.find((x) => x.id === sitesFor) : null);
  const R = (v: number) => Math.round(v * 100) / 100;
</script>

<div class="canvas-wrap" class:rulers={ed.ui.rulers}>
  {#if ed.ui.rulers}
    <div class="ruler-corner"></div>
    <Ruler length={areaW} origin={hostX - scroll.x} zoom={z} slideLength={W} highlight={rulerHL?.x ?? null} onstartguide={(e) => startGuideFromRuler('x', e)} />
    <Ruler vertical length={areaH} origin={hostY - scroll.y} zoom={z} slideLength={H} highlight={rulerHL?.y ?? null} onstartguide={(e) => startGuideFromRuler('y', e)} />
  {/if}
  <div
    class="viewport"
    class:drawing={ed.tool.kind !== 'select'}
    bind:this={viewport}
    bind:clientWidth={areaW}
    bind:clientHeight={areaH}
    tabindex="-1"
    role="application"
    aria-label="Slide editor canvas"
    data-testid="canvas"
    onpointerdown={onPointerDown}
    ondblclick={onDblClick}
    oncontextmenu={onContextMenu}
    onwheel={onWheel}
    onscroll={() => (scroll = { x: viewport.scrollLeft, y: viewport.scrollTop })}
    ondragover={(e) => e.preventDefault()}
    ondrop={onDrop}
    onfocus={() => (ed.focusArea = 'canvas')}
  >
    <div class="stage" style="width:{stageW}px;height:{stageH}px">
      <div class="slide-host" bind:this={host} style="left:{hostX}px;top:{hostY}px;width:{W * z}px;height:{H * z}px" data-testid="slide-host">
        {#if slide || target}
          <SlideView
            doc={ed.doc}
            {slide}
            {target}
            width={W * z}
            editing={ed.editing}
            prompts={true}
            onready={ed.onTextReady}
            oninput={ed.onTextInput}
          />
        {/if}
      </div>

      <div class="overlay" style="left:{hostX}px;top:{hostY}px;width:{W * z}px;height:{H * z}px">
        {#each peerBoxes as box (box.actor + '/' + box.object)}
          <div class="peer-selection" aria-hidden="true" style="left:{box.bounds.x * z}px;top:{box.bounds.y * z}px;width:{box.bounds.w * z}px;height:{box.bounds.h * z}px;border-color:{box.color}"></div>
        {/each}
        {#if ed.ui.grid}
          <div class="grid" style="background-size:{ed.ui.gridSize * z}px {ed.ui.gridSize * z}px"></div>
        {/if}
        {#if ed.ui.guides}
          {#each ed.doc.guides.x as gx, i}
            <div class="guide v" data-guide="x" data-index={i} style="left:{gx * z}px" title="Drag off the slide to remove"></div>
          {/each}
          {#each ed.doc.guides.y as gy, i}
            <div class="guide h" data-guide="y" data-index={i} style="top:{gy * z}px" title="Drag off the slide to remove"></div>
          {/each}
        {/if}
        {#if guidePreview}
          <div class="guide {guidePreview.axis === 'x' ? 'v' : 'h'} preview" style="{guidePreview.axis === 'x' ? 'left' : 'top'}:{guidePreview.pos * z}px"></div>
        {/if}

        {#if cropFull}
          <div class="crop-ghost" style="left:{cropFull.x * z}px;top:{cropFull.y * z}px;width:{cropFull.w * z}px;height:{cropFull.h * z}px;background-image:url('{cropFull.src}')"></div>
        {/if}

        {#if ed.editing && single}
          <div class="edit-box" style="left:{single.x * z}px;top:{single.y * z}px;width:{single.w * z}px;height:{single.h * z}px;transform:rotate({single.rotation}deg)"></div>
        {:else if single && single.type === 'line'}
          {@const ends = lineEnds(single)}
          {#each ends as pt, i}
            <div class="handle round" data-handle="end{i}" data-testid="handle-end{i}" style="left:{pt.x * z}px;top:{pt.y * z}px;cursor:crosshair"></div>
          {/each}
        {:else if single}
          <div
            class="sel-box"
            class:cropping={ed.cropping === single.id}
            style="left:{single.x * z}px;top:{single.y * z}px;width:{single.w * z}px;height:{single.h * z}px;transform:rotate({single.rotation}deg)"
          >
            {#if !single.locked}
              {#each handles as h}
                <div
                  class="handle"
                  class:crop={ed.cropping === single.id}
                  data-handle={ed.cropping === single.id ? `crop-${h}` : h}
                  data-testid="handle-{h}"
                  style="left:{hpos[h][0] * 100}%;top:{hpos[h][1] * 100}%;cursor:{cursorFor(h, single.rotation)}"
                ></div>
              {/each}
              {#if ed.cropping !== single.id}
                <div class="rot-stem"></div>
                <div class="handle round rot" data-handle="rotate" data-testid="handle-rotate" title="Rotate (Shift: 15° steps)"></div>
              {/if}
            {/if}
          </div>
        {:else if multiBox}
          {#each selected as s (s.id)}
            {@const b = elementBounds(s)}
            <div class="member" style="left:{b.x * z}px;top:{b.y * z}px;width:{b.w * z}px;height:{b.h * z}px"></div>
          {/each}
          <div class="sel-box multi" style="left:{multiBox.x * z}px;top:{multiBox.y * z}px;width:{multiBox.w * z}px;height:{multiBox.h * z}px">
            {#each handles as h}
              <div class="handle" data-handle={h} style="left:{hpos[h][0] * 100}%;top:{hpos[h][1] * 100}%;cursor:{cursorFor(h, 0)}"></div>
            {/each}
            <div class="rot-stem"></div>
            <div class="handle round rot" data-handle="rotate" title="Rotate"></div>
          </div>
        {/if}

        {#if siteEl}
          {#each [0, 1, 2, 3] as s}
            {@const c = connectionSite(siteEl, s)}
            <div class="site" style="left:{c.x * z}px;top:{c.y * z}px"></div>
          {/each}
        {/if}

        {#each snapLines as l}
          {#if l.axis === 'x'}
            <div class="snap v" style="left:{l.pos * z}px;top:{l.from * z}px;height:{(l.to - l.from) * z}px"></div>
          {:else}
            <div class="snap h" style="top:{l.pos * z}px;left:{l.from * z}px;width:{(l.to - l.from) * z}px"></div>
          {/if}
        {/each}

        {#if marquee}
          <div class="marquee" style="left:{marquee.x * z}px;top:{marquee.y * z}px;width:{marquee.w * z}px;height:{marquee.h * z}px"></div>
        {/if}
        {#if preview}
          {#if preview.kind === 'rect'}
            <div class="draw-rect" style="left:{Math.min(preview.a.x, preview.b.x) * z}px;top:{Math.min(preview.a.y, preview.b.y) * z}px;width:{Math.abs(preview.b.x - preview.a.x) * z}px;height:{Math.abs(preview.b.y - preview.a.y) * z}px"></div>
          {:else}
            <svg class="draw-line" width={W * z} height={H * z}><line x1={preview.a.x * z} y1={preview.a.y * z} x2={preview.b.x * z} y2={preview.b.y * z} /></svg>
          {/if}
        {/if}
      </div>
    </div>
  </div>
  {#if single}
    <div class="geo-readout" aria-live="polite">
      {#if single.type === 'line'}
        {@const ends = lineEnds(single)}
        {R(Math.hypot(ends[1].x - ends[0].x, ends[1].y - ends[0].y))} px
      {:else}
        X {R(single.x)} · Y {R(single.y)} · {R(single.w)} × {R(single.h)}{single.rotation ? ` · ${R(single.rotation)}°` : ''}
      {/if}
    </div>
  {/if}
</div>

<style>
  .canvas-wrap {
    position: relative;
    flex: 1;
    min-height: 0;
    min-width: 0;
    background: var(--c-canvas);
  }
  .ruler-corner {
    position: absolute;
    left: 0;
    top: 0;
    width: var(--ruler);
    height: var(--ruler);
    background: var(--c-surface-2);
    border-right: 1px solid var(--c-border);
    border-bottom: 1px solid var(--c-border);
    z-index: 4;
  }
  .viewport {
    position: absolute;
    inset: 0;
    overflow: auto;
    outline: none;
  }
  .rulers .viewport {
    left: var(--ruler);
    top: var(--ruler);
  }
  .viewport.drawing {
    cursor: crosshair;
  }
  .viewport.drawing :global(.fp-el) {
    cursor: crosshair !important;
  }
  .stage {
    position: relative;
  }
  .slide-host {
    position: absolute;
    box-shadow: var(--shadow-1);
    background: #fff;
  }
  .slide-host :global(.fp-el) {
    cursor: move;
  }
  .slide-host :global(.fp-editing) {
    cursor: text;
  }
  .peer-selection {position:absolute; border:2px dashed; pointer-events:none;}
  .overlay {
    position: absolute;
    pointer-events: none;
  }
  .grid {
    position: absolute;
    inset: 0;
    background-image: linear-gradient(to right, rgba(26, 115, 232, 0.18) 1px, transparent 1px), linear-gradient(to bottom, rgba(26, 115, 232, 0.18) 1px, transparent 1px);
  }
  .guide {
    position: absolute;
    pointer-events: auto;
    z-index: 2;
  }
  .guide.v {
    top: -2000px;
    bottom: -2000px;
    width: 7px;
    margin-left: -3px;
    cursor: ew-resize;
    background: linear-gradient(to right, transparent 3px, var(--c-guide) 3px, var(--c-guide) 4px, transparent 4px);
  }
  .guide.h {
    left: -2000px;
    right: -2000px;
    height: 7px;
    margin-top: -3px;
    cursor: ns-resize;
    background: linear-gradient(to bottom, transparent 3px, var(--c-guide) 3px, var(--c-guide) 4px, transparent 4px);
  }
  .guide.preview {
    opacity: 0.6;
    pointer-events: none;
  }
  .sel-box,
  .edit-box,
  .member {
    position: absolute;
    transform-origin: 50% 50%;
  }
  .sel-box {
    border: 1px solid var(--c-select);
  }
  .sel-box.multi {
    border-style: dashed;
  }
  .member {
    border: 1px dashed var(--c-select);
    opacity: 0.7;
  }
  .edit-box {
    border: 1px dashed var(--c-select);
  }
  .handle {
    position: absolute;
    width: 9px;
    height: 9px;
    margin: -5px 0 0 -5px;
    background: #fff;
    border: 1px solid var(--c-select);
    pointer-events: auto;
    z-index: 3;
    touch-action: none;
  }
  .handle.round {
    border-radius: 50%;
    width: 11px;
    height: 11px;
    margin: -6px 0 0 -6px;
  }
  .handle.crop {
    background: #202124;
    border-color: #fff;
    width: 10px;
    height: 10px;
  }
  .rot-stem {
    position: absolute;
    left: 50%;
    top: -22px;
    width: 1px;
    height: 22px;
    background: var(--c-select);
  }
  .handle.rot {
    left: 50%;
    top: -24px;
    cursor: grab;
  }
  .crop-ghost {
    position: absolute;
    background-size: 100% 100%;
    opacity: 0.35;
    outline: 1px dashed #fff;
  }
  .site {
    position: absolute;
    width: 9px;
    height: 9px;
    margin: -5px 0 0 -5px;
    border-radius: 50%;
    background: var(--c-select);
    border: 2px solid #fff;
  }
  .snap {
    position: absolute;
    background: var(--c-smart-guide);
  }
  .snap.v {
    width: 1px;
  }
  .snap.h {
    height: 1px;
  }
  .marquee {
    position: absolute;
    border: 1px solid var(--c-select);
    background: rgba(26, 115, 232, 0.08);
  }
  .draw-rect {
    position: absolute;
    border: 1px dashed var(--c-select);
    background: rgba(26, 115, 232, 0.06);
  }
  .draw-line {
    position: absolute;
    left: 0;
    top: 0;
    overflow: visible;
  }
  .draw-line line {
    stroke: var(--c-select);
    stroke-width: 2;
    stroke-dasharray: 4 3;
  }
  .geo-readout {
    position: absolute;
    right: var(--sp-3);
    bottom: var(--sp-3);
    font-size: var(--fs-xs);
    color: var(--c-text-2);
    background: var(--c-surface);
    border: 1px solid var(--c-border);
    border-radius: var(--radius-sm);
    padding: 2px var(--sp-2);
    pointer-events: none;
    z-index: 5;
  }
</style>
