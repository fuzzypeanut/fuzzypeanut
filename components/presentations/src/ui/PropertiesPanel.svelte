<script lang="ts">
  import { ed } from '../editor/store.svelte';
  import * as A from '../editor/actions';
  import * as C from '../model/commands';
  import { SHAPE_LABELS } from '../editor/menus';
  import { THEMES } from '../model/themes';
  import { SLIDE_SIZES } from '../model/defaults';
  import { EFFECT_LABELS, TRANSITION_LABELS } from '../model/animation';
  import { unionRect, elementBounds } from '../model/geometry';
  import type { AnimationEffect, AnimationTrigger, Animation, SlideElement, TransitionKind, TextBody, ShapeKind } from '../model/types';
  import { SHAPE_KINDS } from '../model/types';
  import NumField from './NumField.svelte';
  import ColorPicker from './ColorPicker.svelte';
  import Icon from './Icon.svelte';
  import { orderItems } from '../editor/menus';

  const sel = $derived(ed.selected);
  const one = $derived(sel.length === 1 ? sel[0] : null);
  const box = $derived(sel.length ? unionRect(sel.map((e) => ({ x: e.x, y: e.y, w: e.w, h: e.h }))) : null);
  const bounds = $derived(sel.length > 1 ? unionRect(sel.map(elementBounds)) : null);
  const textEls = $derived(sel.filter((e) => e.type === 'shape') as Extract<SlideElement, { type: 'shape' }>[]);
  const body = $derived<TextBody | null>(textEls[0]?.text ?? null);
  const inSlides = $derived(ed.mode === 'slides');

  const tabs = [
    { id: 'format', label: 'Format' },
    { id: 'slide', label: 'Slide' },
    { id: 'animate', label: 'Animate' },
  ] as const;

  function geom(patch: { x?: number; y?: number; w?: number; h?: number; rotation?: number }) {
    if (!sel.length) return;
    const g: Record<string, any> = {};
    if (one) {
      const p = { ...patch };
      if (one.type === 'image' && one.lockAspect && one.h > 0) {
        if (p.w !== undefined && p.h === undefined) p.h = p.w * (one.h / one.w);
        else if (p.h !== undefined && p.w === undefined) p.w = p.h * (one.w / one.h);
      }
      g[one.id] = p;
    } else if (box) {
      // Multi-selection: X/Y move the whole selection; W/H scale it.
      const sx = patch.w ? patch.w / box.w : 1;
      const sy = patch.h ? patch.h / box.h : 1;
      const dx = patch.x !== undefined ? patch.x - box.x : 0;
      const dy = patch.y !== undefined ? patch.y - box.y : 0;
      for (const e of sel) {
        g[e.id] = { x: box.x + (e.x - box.x) * sx + dx, y: box.y + (e.y - box.y) * sy + dy, w: e.w * sx, h: e.h * sy };
        if (patch.rotation !== undefined) g[e.id].rotation = patch.rotation;
      }
    }
    ed.exec('Position and size', C.setGeometry(ed.ref, g));
    for (const id of Object.keys(g)) ed.refit(id);
  }

  function upd(label: string, patch: Record<string, unknown> | ((e: SlideElement) => void), ids = sel.map((e) => e.id)) {
    if (ids.length) ed.exec(label, C.updateElements(ed.ref, ids, patch as any));
  }

  function textProps(patch: Partial<Omit<TextBody, 'paragraphs'>>) {
    const ids = textEls.map((e) => e.id);
    if (!ids.length) return;
    ed.exec('Text options', C.setTextBodyProps(ed.ref, ids, patch));
    for (const id of ids) {
      ed.autoSize(id, null);
      ed.refit(id);
    }
  }

  const same = <T,>(vals: T[]): T | null => (vals.length && vals.every((v) => v === vals[0]) ? vals[0] : null);
  const opacity = $derived(same(sel.map((e) => Math.round(e.opacity * 100))));

  /* -------------------------------------------------------- slide tab */
  const bg = $derived((void ed.version, A.currentBackground()));
  const sizeId = $derived(SLIDE_SIZES.find((s) => s.w === ed.doc.size.w && s.h === ed.doc.size.h)?.id ?? 'custom');
  const layouts = $derived(ed.doc.layouts);
  const ownBg = $derived(inSlides ? !!ed.slide.background : true);

  function setBg(patch: Partial<{ color: string; image: string | null; fit: 'cover' | 'contain' | 'stretch' }>) {
    const ref = ed.mode === 'master' && ed.masterTarget ? ed.masterTarget : ed.ref;
    ed.exec('Background', C.setBackground(ref, { ...bg, ...patch } as any));
  }

  /* ------------------------------------------------------ animate tab */
  const slide = $derived(inSlides ? ed.slide : null);
  const anims = $derived(slide?.animations ?? []);
  const elName = (id: string) => {
    const el = slide?.elements.find((e) => e.id === id);
    if (!el) return 'Missing object';
    if (el.name) return el.name;
    if (el.type === 'shape') {
      const t = el.text.paragraphs.map((p) => p.runs.map((r) => r.text).join('')).join(' ').trim();
      if (t) return t.length > 28 ? t.slice(0, 28) + '…' : t;
      return el.textBox ? 'Text box' : SHAPE_LABELS[el.shape];
    }
    return { image: 'Image', line: 'Line', table: 'Table', chart: 'Chart' }[el.type];
  };
  let effect = $state<AnimationEffect>('fade');

  function addAnim() {
    if (!slide || !sel.length) return;
    ed.exec('Add animation', (d) => {
      sel.forEach((e, i) =>
        C.addAnimation(slide.id, { elementId: e.id, effect, trigger: i === 0 ? 'click' : 'with', duration: 500, delay: 0, direction: effect === 'flyIn' ? 'left' : undefined })(d),
      );
    });
  }
  function updAnim(a: Animation, patch: Partial<Animation>) {
    if (slide) ed.exec('Edit animation', C.updateAnimation(slide.id, a.id, patch));
  }
  function previewSlide(kind: 'transition' | 'animation') {
    if (slide) ed.preview = { slideId: slide.id, kind, key: Date.now() };
  }
</script>

<aside class="panel" aria-label="Properties" data-testid="properties-panel">
  <div class="tabs" role="tablist">
    {#each tabs as t}
      <button role="tab" class:active={ed.panelTab === t.id} aria-selected={ed.panelTab === t.id} data-testid="tab-{t.id}" onclick={() => (ed.panelTab = t.id)}>{t.label}</button>
    {/each}
    <button class="icon-btn close" title="Close panel" aria-label="Close panel" onclick={() => { ed.ui.panel = false; ed.savePrefs(); }}><Icon name="close" size={16} /></button>
  </div>

  <div class="body">
    {#if ed.panelTab === 'format'}
      {#if !sel.length}
        <p class="muted hint">Select an object on the slide to edit its size, position, colours and text options.</p>
      {:else}
        <section>
          <h3>{one ? (one.name || elName(one.id) || one.type) : `${sel.length} objects`}</h3>
          <div class="grid2">
            <NumField label="X" unit="px" value={box?.x ?? null} testId="prop-x" oncommit={(v) => geom({ x: v })} />
            <NumField label="Y" unit="px" value={box?.y ?? null} testId="prop-y" oncommit={(v) => geom({ y: v })} />
            <NumField label="Width" unit="px" min={1} value={box?.w ?? null} testId="prop-w" oncommit={(v) => geom({ w: v })} />
            <NumField label="Height" unit="px" min={1} value={box?.h ?? null} testId="prop-h" oncommit={(v) => geom({ h: v })} />
            <NumField label="Rotation" unit="°" value={same(sel.map((e) => e.rotation))} testId="prop-rotation" oncommit={(v) => geom({ rotation: ((v % 360) + 360) % 360 })} />
            <NumField label="Opacity" unit="%" min={0} max={100} digits={0} value={opacity} testId="prop-opacity" oncommit={(v) => upd('Opacity', { opacity: v / 100 })} />
          </div>
          {#if bounds}<p class="muted small">Selection bounds {Math.round(bounds.w)} × {Math.round(bounds.h)} px</p>{/if}
          <div class="row wrap">
            {#if one?.type === 'image'}
              <label class="check"><input type="checkbox" checked={one.lockAspect} data-testid="prop-lock-aspect" onchange={(e) => upd('Lock aspect ratio', { lockAspect: (e.target as HTMLInputElement).checked })} /> Lock aspect ratio</label>
            {/if}
            <label class="check"><input type="checkbox" checked={sel.every((e) => e.locked)} onchange={(e) => upd('Lock position', { locked: (e.target as HTMLInputElement).checked })} /> Lock position</label>
          </div>
          <div class="row wrap">
            <button class="btn small" onclick={() => A.flipSel('h')}><Icon name="flipH" size={16} /> Flip H</button>
            <button class="btn small" onclick={() => A.flipSel('v')}><Icon name="flipV" size={16} /> Flip V</button>
            <button class="btn small" onclick={() => A.rotateSel(90)}><Icon name="rotate" size={16} /> 90°</button>
          </div>
          <div class="row wrap">
            {#each orderItems() as it}
              <button class="btn small" onclick={it.action} disabled={it.disabled}>{it.label}</button>
            {/each}
          </div>
          {#if one}
            <label class="field">
              <span>Name (for animations and accessibility)</span>
              <input class="input" value={one.name ?? ''} placeholder="Unnamed" onkeydown={(e) => e.stopPropagation()} onchange={(e) => upd('Rename object', { name: (e.target as HTMLInputElement).value || undefined })} />
            </label>
          {/if}
        </section>

        {#if one?.type === 'shape'}
          <section>
            <h3>Shape</h3>
            <label class="field">
              <span>Shape type</span>
              <select class="input" value={one.shape} onchange={(e) => upd('Change shape', { shape: (e.target as HTMLSelectElement).value as ShapeKind })}>
                {#each SHAPE_KINDS as s}<option value={s}>{SHAPE_LABELS[s]}</option>{/each}
              </select>
            </label>
            {#if ed.mode === 'master'}
              <label class="field">
                <span>Placeholder</span>
                <select class="input" value={one.placeholder ?? ''} onchange={(e) => upd('Placeholder', { placeholder: ((e.target as HTMLSelectElement).value || null) as any })}>
                  <option value="">None (decoration)</option>
                  <option value="title">Title</option>
                  <option value="subtitle">Subtitle</option>
                  <option value="body">Body</option>
                </select>
              </label>
            {/if}
          </section>
        {/if}

        {#if sel.some((e) => e.type === 'shape' || e.type === 'image' || e.type === 'line')}
          {@const s0 = sel.find((e) => e.type === 'shape' || e.type === 'image' || e.type === 'line') as any}
          <section>
            <h3>Fill and border</h3>
            <div class="row">
              {#if s0.type === 'shape'}
                <ColorPicker label="Fill" icon="fill" value={s0.fill} onpick={(c) => upd('Fill colour', { fill: c }, sel.filter((e) => e.type === 'shape').map((e) => e.id))} />
              {/if}
              <ColorPicker label="Border" icon="border" value={s0.stroke.color} allowNone={s0.type !== 'line'} onpick={(c) => upd('Border colour', (e: any) => { if (e.stroke) e.stroke.color = c; })} />
              <NumField label="Weight" unit="px" min={0} max={50} value={s0.stroke.width} oncommit={(v) => upd('Border weight', (e: any) => { if (e.stroke) e.stroke.width = v; })} />
              <label class="field">
                <span>Dash</span>
                <select class="input" value={s0.stroke.dash} onchange={(ev) => upd('Dash', (e: any) => { if (e.stroke) e.stroke.dash = (ev.target as HTMLSelectElement).value; })}>
                  <option value="solid">Solid</option><option value="dash">Dash</option><option value="dot">Dot</option><option value="dashDot">Dash-dot</option>
                </select>
              </label>
            </div>
          </section>
        {/if}

        {#if one?.type === 'line'}
          <section>
            <h3>Line</h3>
            <div class="grid2">
              {#each [['startArrow', 'Start'], ['endArrow', 'End']] as [k, lbl]}
                <label class="field">
                  <span>{lbl}</span>
                  <select class="input" value={(one as any)[k]} onchange={(e) => upd('Arrow', { [k]: (e.target as HTMLSelectElement).value })}>
                    {#each ['none', 'arrow', 'triangle', 'oval', 'diamond'] as a}<option value={a}>{a}</option>{/each}
                  </select>
                </label>
              {/each}
            </div>
            {#if one.connector}
              <label class="field">
                <span>Connector</span>
                <select class="input" value={one.connector.kind} onchange={(e) => upd('Connector type', (x: any) => { x.connector.kind = (e.target as HTMLSelectElement).value; })}>
                  <option value="straight">Straight</option><option value="elbow">Elbow</option>
                </select>
              </label>
              <p class="muted small">{one.connector.start ? 'Start attached' : 'Start free'} · {one.connector.end ? 'end attached' : 'end free'}. Drag an end onto a blue site to attach.</p>
            {/if}
          </section>
        {/if}

        {#if one?.type === 'image'}
          <section>
            <h3>Image</h3>
            <div class="grid2">
              {#each [['l', 'Crop left'], ['r', 'Crop right'], ['t', 'Crop top'], ['b', 'Crop bottom']] as [k, lbl]}
                <NumField label={lbl} unit="%" min={0} max={95} value={(one.crop as any)[k] * 100} oncommit={(v) => {
                  const c = { ...one.crop, [k]: v / 100 };
                  if (c.l + c.r > 0.95 || c.t + c.b > 0.95) return;
                  // Keep the visible scale: resize the frame by the change in visible fraction.
                  const fw = one.w / (1 - one.crop.l - one.crop.r);
                  const fh = one.h / (1 - one.crop.t - one.crop.b);
                  ed.exec('Crop', C.setGeometry(ed.ref, { [one.id]: { x: one.x + (c.l - one.crop.l) * fw, y: one.y + (c.t - one.crop.t) * fh, w: fw * (1 - c.l - c.r), h: fh * (1 - c.t - c.b), crop: c } }));
                }} />
              {/each}
            </div>
            <div class="row wrap">
              <button class="btn small" data-testid="prop-crop" onclick={() => (ed.cropping = ed.cropping === one.id ? null : one.id)}><Icon name="crop" size={16} /> {ed.cropping === one.id ? 'Done cropping' : 'Crop on slide'}</button>
              <button class="btn small" onclick={() => ed.exec('Reset image', C.setGeometry(ed.ref, { [one.id]: { crop: { l: 0, t: 0, r: 0, b: 0 }, w: one.w / (1 - one.crop.l - one.crop.r), h: one.h / (1 - one.crop.t - one.crop.b) } }))}>Reset crop</button>
              <button class="btn small" onclick={() => A.replaceImage()}>Replace…</button>
            </div>
          </section>
        {/if}

        {#if body}
          <section>
            <h3>Text box</h3>
            <div class="grid2">
              <label class="field">
                <span>Vertical align</span>
                <select class="input" value={body.vAlign} data-testid="prop-valign" onchange={(e) => textProps({ vAlign: (e.target as HTMLSelectElement).value as any })}>
                  <option value="top">Top</option><option value="middle">Middle</option><option value="bottom">Bottom</option>
                </select>
              </label>
              <label class="field">
                <span>Autofit</span>
                <select class="input" value={body.autofit} data-testid="prop-autofit" onchange={(e) => textProps({ autofit: (e.target as HTMLSelectElement).value as any })}>
                  <option value="none">Do not autofit</option>
                  <option value="shrink">Shrink text on overflow</option>
                  <option value="resize">Resize shape to fit text</option>
                </select>
              </label>
            </div>
            <label class="check"><input type="checkbox" checked={body.wrap} data-testid="prop-wrap" onchange={(e) => textProps({ wrap: (e.target as HTMLInputElement).checked })} /> Wrap text in shape</label>
            <div class="grid4">
              {#each ['Top', 'Right', 'Bottom', 'Left'] as lbl, i}
                <NumField label="{lbl} pad" unit="px" min={0} max={200} digits={0} value={body.insets[i]} oncommit={(v) => { const ins = [...body.insets] as [number, number, number, number]; ins[i] = v; textProps({ insets: ins }); }} />
              {/each}
            </div>
            {#if body.autofit === 'shrink' && body.fitScale && body.fitScale < 1}
              <p class="muted small">Text shrunk to {Math.round(body.fitScale * 100)}% to fit.</p>
            {/if}
          </section>
        {/if}

        {#if one?.type === 'table'}
          <section>
            <h3>Table</h3>
            <div class="row">
              <ColorPicker label="Borders" icon="border" value={one.borderColor} allowNone={false} onpick={(c) => upd('Table borders', { borderColor: c ?? '#000000' })} />
              <NumField label="Border width" unit="px" min={0} max={10} value={one.borderWidth} oncommit={(v) => upd('Table borders', { borderWidth: v })} />
              <ColorPicker label="Cell fill (all)" icon="fill" value={null} onpick={(c) => ed.exec('Cell fill', C.setCellFill(ed.ref, one.id, ed.editing?.cell ? [ed.editing.cell] : 'all', c))} />
            </div>
            <p class="muted small">{one.rows.length} rows × {one.colWidths.length} columns. Right-click a cell to add or remove rows and columns.</p>
            <div class="row wrap">
              <button class="btn small" onclick={() => ed.exec('Insert row', C.insertTableRow(ed.ref, one.id, one.rows.length))}>Add row</button>
              <button class="btn small" onclick={() => ed.exec('Insert column', C.insertTableColumn(ed.ref, one.id, one.colWidths.length))}>Add column</button>
              <button class="btn small" disabled={one.rows.length < 2} onclick={() => ed.exec('Delete row', C.deleteTableRow(ed.ref, one.id, one.rows.length - 1))}>Remove last row</button>
              <button class="btn small" disabled={one.colWidths.length < 2} onclick={() => ed.exec('Delete column', C.deleteTableColumn(ed.ref, one.id, one.colWidths.length - 1))}>Remove last column</button>
            </div>
          </section>
        {/if}

        {#if one?.type === 'chart'}
          <section>
            <h3>Chart</h3>
            <label class="field">
              <span>Type</span>
              <select class="input" value={one.chartType} data-testid="prop-chart-type" onchange={(e) => upd('Chart type', { chartType: (e.target as HTMLSelectElement).value })}>
                <option value="column">Column</option><option value="bar">Bar</option><option value="line">Line</option><option value="pie">Pie</option>
              </select>
            </label>
            <label class="field"><span>Title</span><input class="input" value={one.title} onkeydown={(e) => e.stopPropagation()} onchange={(e) => upd('Chart title', { title: (e.target as HTMLInputElement).value })} /></label>
            <div class="row wrap">
              <label class="check"><input type="checkbox" checked={one.legend} onchange={(e) => upd('Chart legend', { legend: (e.target as HTMLInputElement).checked })} /> Legend</label>
              <label class="check"><input type="checkbox" checked={one.dataLabels} onchange={(e) => upd('Data labels', { dataLabels: (e.target as HTMLInputElement).checked })} /> Data labels</label>
            </div>
            <div class="row">
              <ColorPicker label="Text colour" icon="color" value={one.textColor} allowNone={false} onpick={(c) => upd('Chart text colour', { textColor: c ?? 'theme:dk1' })} />
              <NumField label="Font size" unit="pt" min={6} max={40} value={one.fontSize} oncommit={(v) => upd('Chart font size', { fontSize: v })} />
            </div>
            <button class="btn small" onclick={() => (ed.dialog = { kind: 'chartData', data: { id: one.id } })}><Icon name="table" size={16} /> Edit data…</button>
          </section>
        {/if}

        <section>
          <h3>Link</h3>
          {#if one?.link}
            <p class="small link"><a href={one.link} target="_blank" rel="noopener noreferrer">{one.link}</a></p>
          {/if}
          <div class="row">
            <button class="btn small" onclick={() => (ed.dialog = { kind: 'link' })}><Icon name="link" size={16} /> {one?.link ? 'Edit link' : 'Add link'}</button>
            {#if one?.link}<button class="btn small" onclick={() => upd('Remove link', { link: null })}>Remove</button>{/if}
          </div>
        </section>
      {/if}
    {:else if ed.panelTab === 'slide'}
      <section>
        <h3>{inSlides ? `Slide ${ed.slideIndex + 1}` : ed.masterTarget?.kind === 'master' ? 'Master' : 'Layout'}</h3>
        <div class="row">
          <ColorPicker label="Background colour" icon="background" value={bg.color} allowNone={false} testId="prop-bg-color" onpick={(c) => setBg({ color: c ?? '#ffffff' })} />
          <button class="btn small" onclick={() => A.setBackgroundImage()}><Icon name="image" size={16} /> Image…</button>
          {#if bg.image}<button class="btn small" onclick={() => setBg({ image: null })}>Remove image</button>{/if}
        </div>
        {#if bg.image}
          <label class="field">
            <span>Image fit</span>
            <select class="input" value={bg.fit ?? 'cover'} onchange={(e) => setBg({ fit: (e.target as HTMLSelectElement).value as any })}>
              <option value="cover">Fill (crop)</option><option value="contain">Fit (letterbox)</option><option value="stretch">Stretch</option>
            </select>
          </label>
        {/if}
        {#if inSlides}
          <div class="row wrap">
            {#if ownBg}<button class="btn small" onclick={() => ed.exec('Reset background', C.setBackground(ed.ref, null))}>Use layout background</button>{/if}
            <button class="btn small" onclick={() => ed.exec('Background for all slides', C.setBackground('all', { ...bg }))}>Apply to all slides</button>
          </div>
          <label class="field">
            <span>Layout</span>
            <select class="input" value={ed.slide.layoutId} data-testid="prop-layout" onchange={(e) => A.applyLayout((e.target as HTMLSelectElement).value)}>
              {#each layouts as l}<option value={l.id}>{l.name}</option>{/each}
            </select>
          </label>
          <label class="check"><input type="checkbox" checked={ed.slide.hidden} data-testid="prop-hidden" onchange={() => A.toggleHidden()} /> Skip this slide in the slideshow</label>
          <button class="btn small" onclick={() => A.enterMaster()}><Icon name="master" size={16} /> Edit master and layouts</button>
        {/if}
      </section>
      <section>
        <h3>Presentation</h3>
        <label class="field">
          <span>Theme</span>
          <select class="input" value={ed.doc.theme.id} data-testid="prop-theme" onchange={(e) => { const t = THEMES.find((x) => x.id === (e.target as HTMLSelectElement).value); if (t) ed.exec('Theme', C.setTheme(structuredClone(t))); }}>
            {#if !THEMES.some((t) => t.id === ed.doc.theme.id)}<option value={ed.doc.theme.id}>{ed.doc.theme.name}</option>{/if}
            {#each THEMES as t}<option value={t.id}>{t.name}</option>{/each}
          </select>
        </label>
        <div class="swatches">
          {#each ['dk1', 'lt1', 'dk2', 'lt2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6'] as k}
            <span style="background:{(ed.doc.theme.colors as any)[k]}" title={k}></span>
          {/each}
        </div>
        <p class="muted small">Fonts: {ed.doc.theme.fonts.heading} / {ed.doc.theme.fonts.body}</p>
        <label class="field">
          <span>Slide size</span>
          <select class="input" value={sizeId} onchange={(e) => { const s = SLIDE_SIZES.find((x) => x.id === (e.target as HTMLSelectElement).value); if (s) ed.exec('Slide size', C.setSlideSize(s.w, s.h, true)); }}>
            {#each SLIDE_SIZES as s}<option value={s.id}>{s.label} ({s.w}×{s.h})</option>{/each}
            {#if sizeId === 'custom'}<option value="custom">Custom ({ed.doc.size.w}×{ed.doc.size.h})</option>{/if}
          </select>
        </label>
        <button class="btn small" onclick={() => (ed.dialog = { kind: 'pageSetup' })}>Custom size…</button>
      </section>
    {:else}
      {#if !slide}
        <p class="muted hint">Transitions and animations belong to slides. Close the master view to edit them.</p>
      {:else}
        <section>
          <h3>Slide transition</h3>
          <div class="grid2">
            <label class="field">
              <span>Effect</span>
              <select class="input" value={slide.transition.type} data-testid="prop-transition" onchange={(e) => ed.exec('Transition', C.setTransition([...new Set([...ed.selectedSlideIds, slide.id])], { ...slide.transition, type: (e.target as HTMLSelectElement).value as TransitionKind }))}>
                {#each Object.entries(TRANSITION_LABELS) as [k, v]}<option value={k}>{v}</option>{/each}
              </select>
            </label>
            <NumField label="Duration" unit="s" min={0.1} max={10} step={0.1} value={slide.transition.duration / 1000} oncommit={(v) => ed.exec('Transition', C.setTransition([slide.id], { ...slide.transition, duration: Math.round(v * 1000) }))} />
          </div>
          <div class="row">
            <button class="btn small" disabled={slide.transition.type === 'none'} data-testid="preview-transition" onclick={() => previewSlide('transition')}><Icon name="play" size={16} /> Preview</button>
            <button class="btn small" onclick={() => ed.exec('Transition for all slides', C.setTransition(ed.doc.slides.map((s) => s.id), { ...slide.transition }))}>Apply to all slides</button>
          </div>
        </section>
        <section>
          <h3>Object animations</h3>
          <div class="row">
            <select class="input grow" bind:value={effect} aria-label="Animation effect" data-testid="anim-effect">
              {#each Object.entries(EFFECT_LABELS) as [k, v]}<option value={k}>{v}</option>{/each}
            </select>
            <button class="btn small primary" disabled={!sel.length} data-testid="add-animation" onclick={addAnim}><Icon name="plus" size={16} /> Add</button>
          </div>
          {#if !sel.length}<p class="muted small">Select an object on the slide, then add an animation.</p>{/if}
          <ol class="anims" data-testid="animation-list">
            {#each anims as a, i (a.id)}
              <li class:selected={ed.selection.includes(a.elementId)}>
                <div class="anim-head">
                  <button class="link-btn" onclick={() => ed.select([a.elementId])}>{i + 1}. {EFFECT_LABELS[a.effect]} · {elName(a.elementId)}</button>
                  <span class="spacer"></span>
                  <button class="icon-btn sm" title="Move earlier" aria-label="Move earlier" disabled={i === 0} onclick={() => ed.exec('Reorder animation', C.moveAnimation(slide.id, a.id, -1))}><Icon name="up" size={14} /></button>
                  <button class="icon-btn sm" title="Move later" aria-label="Move later" disabled={i === anims.length - 1} onclick={() => ed.exec('Reorder animation', C.moveAnimation(slide.id, a.id, 1))}><Icon name="down" size={14} /></button>
                  <button class="icon-btn sm" title="Remove" aria-label="Remove animation" onclick={() => ed.exec('Remove animation', C.removeAnimation(slide.id, a.id))}><Icon name="trash" size={14} /></button>
                </div>
                <div class="grid2">
                  <select class="input" value={a.effect} aria-label="Effect" onchange={(e) => updAnim(a, { effect: (e.target as HTMLSelectElement).value as AnimationEffect })}>
                    {#each Object.entries(EFFECT_LABELS) as [k, v]}<option value={k}>{v}</option>{/each}
                  </select>
                  <select class="input" value={a.trigger} aria-label="Start" onchange={(e) => updAnim(a, { trigger: (e.target as HTMLSelectElement).value as AnimationTrigger })}>
                    <option value="click">On click</option><option value="with">With previous</option><option value="after">After previous</option>
                  </select>
                  <NumField label="Duration" unit="s" min={0.05} max={20} step={0.1} value={a.duration / 1000} oncommit={(v) => updAnim(a, { duration: Math.round(v * 1000) })} />
                  <NumField label="Delay" unit="s" min={0} max={20} step={0.1} value={a.delay / 1000} oncommit={(v) => updAnim(a, { delay: Math.round(v * 1000) })} />
                  {#if a.effect === 'flyIn' || a.effect === 'wipe'}
                    <select class="input" value={a.direction ?? 'left'} aria-label="Direction" onchange={(e) => updAnim(a, { direction: (e.target as HTMLSelectElement).value as any })}>
                      <option value="left">From left</option><option value="right">From right</option><option value="up">From top</option><option value="down">From bottom</option>
                    </select>
                  {/if}
                </div>
              </li>
            {:else}
              <li class="empty muted">No animations on this slide.</li>
            {/each}
          </ol>
          <button class="btn small" disabled={!anims.length} data-testid="preview-animation" onclick={() => previewSlide('animation')}><Icon name="play" size={16} /> Preview animations</button>
          <p class="muted small">Motion paths, emphasis effects, sound and per-paragraph builds are not supported. Animations are not written to PPTX/ODP files yet (reported when exporting).</p>
        </section>
      {/if}
    {/if}
  </div>
</aside>

<style>
  .panel {
    width: var(--w-panel);
    flex: none;
    display: flex;
    flex-direction: column;
    background: var(--c-surface);
    border-left: 1px solid var(--c-border);
    min-height: 0;
  }
  @media (max-width: 700px) {
    .panel {
      position: absolute;
      top: 0;
      right: 0;
      bottom: 0;
      z-index: 20;
      box-shadow: var(--shadow-2);
    }
  }
  .tabs {
    display: flex;
    align-items: center;
    border-bottom: 1px solid var(--c-border);
    padding: 0 var(--sp-2);
  }
  .tabs button[role='tab'] {
    border: 0;
    background: none;
    padding: var(--sp-3) var(--sp-3);
    color: var(--c-text-2);
    font: inherit;
    font-size: var(--fs-sm);
    font-weight: 500;
    cursor: pointer;
    border-bottom: 2px solid transparent;
  }
  .tabs button.active {
    color: var(--c-active-text);
    border-bottom-color: var(--c-accent);
  }
  .tabs .close {
    margin-left: auto;
  }
  .body {
    overflow: auto;
    padding: var(--sp-3) var(--sp-4) var(--sp-6);
    flex: 1;
  }
  section {
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
    padding: var(--sp-3) 0 var(--sp-4);
    border-bottom: 1px solid var(--c-border);
  }
  h3 {
    margin: 0;
    font-size: var(--fs-sm);
    font-weight: 600;
    color: var(--c-text);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .hint {
    font-size: var(--fs-sm);
    line-height: 1.5;
  }
  .small {
    font-size: var(--fs-xs);
    margin: 0;
    line-height: 1.4;
  }
  .wrap {
    flex-wrap: wrap;
  }
  .grid4 {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    gap: var(--sp-2);
  }
  .check {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    font-size: var(--fs-sm);
  }
  .grow {
    flex: 1;
    min-width: 0;
  }
  .swatches {
    display: flex;
    gap: 3px;
  }
  .swatches span {
    width: 20px;
    height: 20px;
    border-radius: 3px;
    border: 1px solid var(--c-border);
  }
  .link {
    word-break: break-all;
  }
  .link a {
    color: var(--c-active-text);
  }
  .anims {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
  }
  .anims li {
    border: 1px solid var(--c-border);
    border-radius: var(--radius-sm);
    padding: var(--sp-2);
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
  }
  .anims li.selected {
    border-color: var(--c-accent);
  }
  .anims li.empty {
    border-style: dashed;
    font-size: var(--fs-sm);
  }
  .anim-head {
    display: flex;
    align-items: center;
    gap: 2px;
  }
  .link-btn {
    border: 0;
    background: none;
    padding: 0;
    font: inherit;
    font-size: var(--fs-sm);
    color: var(--c-text);
    text-align: left;
    cursor: pointer;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .spacer {
    flex: 1;
  }
  .icon-btn.sm {
    width: 24px;
    height: 24px;
  }
</style>
