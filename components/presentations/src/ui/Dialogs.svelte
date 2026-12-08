<script lang="ts">
  import { ed } from '../editor/store.svelte';
  import * as A from '../editor/actions';
  import * as C from '../model/commands';
  import { SLIDE_SIZES } from '../model/defaults';
  import { adapters } from '../adapters/local';
  import type { DocumentSummary, FidelityIssue, RevisionSummary } from '../adapters/interfaces';
  import { memoryUsage, perfSamples, percentile, showMeter } from '../editor/perf';
  import { MOD } from '../editor/menus';
  import { safeUrl } from '../model/util';
  import type { ChartElement } from '../model/types';
  import Icon from './Icon.svelte';

  const d = $derived(ed.dialog);
  const close = () => (ed.dialog = null);

  const titles: Record<string, string> = {
    pageSetup: 'Page setup',
    link: 'Insert link',
    shortcuts: 'Keyboard shortcuts',
    versions: 'Version history',
    open: 'Open a presentation',
    report: 'File fidelity report',
    perf: 'Performance',
    about: 'Supported features and limits',
    chartData: 'Chart data',
    rename: 'Rename',
    'image-url': 'Insert image by URL',
    theme: 'Theme',
    background: 'Background',
  };

  /* --------------------------------------------------------- page setup */
  let sizeId = $state('16:9');
  let cw = $state(960);
  let ch = $state(540);
  let unit = $state<'px' | 'in' | 'cm'>('in');
  let scaleContent = $state(true);
  const toUnit = (px: number) => (unit === 'px' ? px : unit === 'in' ? px / 96 : (px / 96) * 2.54);
  const fromUnit = (v: number) => (unit === 'px' ? v : unit === 'in' ? v * 96 : (v / 2.54) * 96);

  /* -------------------------------------------------------------- link */
  let url = $state('');
  let linkErr = $state('');

  /* ------------------------------------------------------------ rename */
  let name = $state('');

  /* ------------------------------------------------ open / versions */
  let docs = $state<DocumentSummary[]>([]);
  let revs = $state<RevisionSummary[]>([]);
  let versionLabel = $state('');
  let loading = $state(false);

  /* -------------------------------------------------------- chart data */
  let chartCats = $state<string[]>([]);
  let chartSeries = $state<{ name: string; color: string; values: string[] }[]>([]);
  const chartEl = $derived(d?.kind === 'chartData' ? (ed.elements.find((e) => e.id === d.data?.id) as ChartElement | undefined) : undefined);

  let lastKind: string | null = null;
  $effect(() => {
    const k = d?.kind ?? null;
    if (k === lastKind) return;
    lastKind = k;
    if (!d) return;
    if (k === 'pageSetup') {
      cw = ed.doc.size.w;
      ch = ed.doc.size.h;
      sizeId = SLIDE_SIZES.find((s) => s.w === cw && s.h === ch)?.id ?? 'custom';
    } else if (k === 'link') {
      const one = ed.selected[0];
      url = (ed.editing ? ed.textStyle.link : one?.link) ?? '';
      linkErr = '';
    } else if (k === 'rename') {
      name = d.data?.layoutId ? ed.doc.layouts.find((l) => l.id === d.data.layoutId)?.name ?? '' : ed.doc.title;
    } else if (k === 'open') {
      loading = true;
      adapters().persistence.list().then((l) => {
        docs = l.sort((a, b) => b.modified.localeCompare(a.modified));
        loading = false;
      });
    } else if (k === 'versions') {
      refreshRevs();
    } else if (k === 'chartData') {
      const c = ed.elements.find((e) => e.id === d.data?.id) as ChartElement | undefined;
      if (c) {
        chartCats = [...c.categories];
        chartSeries = c.series.map((s) => ({ name: s.name, color: s.color, values: c.categories.map((_, i) => String(s.values[i] ?? '')) }));
      }
    } else if (k === 'image-url') {
      url = '';
    }
  });

  function refreshRevs() {
    loading = true;
    adapters().revisions.list(ed.doc.id).then((l) => {
      revs = l.sort((a, b) => b.created.localeCompare(a.created));
      loading = false;
    });
  }

  function applyPageSetup() {
    const s = SLIDE_SIZES.find((x) => x.id === sizeId);
    const w = Math.round(s ? s.w : cw);
    const h = Math.round(s ? s.h : ch);
    if (w < 96 || h < 96 || w > 5760 || h > 5760) {
      ed.toast('Slide size must be between 1 and 60 inches.', 'error');
      return;
    }
    if (w !== ed.doc.size.w || h !== ed.doc.size.h) ed.exec('Page setup', C.setSlideSize(w, h, scaleContent));
    close();
  }

  function applyLink() {
    const v = url.trim();
    if (!v) {
      A.setLink(null);
      close();
      return;
    }
    let full = v;
    if (/^#?slide=\d+$/i.test(v)) full = v.startsWith('#') ? v : `#${v}`;
    else if (!/^[a-z][a-z0-9+.-]*:/i.test(v)) full = v.includes('@') && !v.includes('/') ? `mailto:${v}` : `https://${v}`;
    if (!full.startsWith('#') && !safeUrl(full)) {
      linkErr = 'Only web, e-mail and slide links are allowed.';
      return;
    }
    A.setLink(full);
    close();
  }

  function applyRename() {
    const v = name.trim();
    if (!v) return;
    if (d?.data?.layoutId) ed.exec('Rename layout', C.renameLayout(d.data.layoutId, v));
    else ed.exec('Rename presentation', C.renamePresentation(v));
    close();
  }

  function applyChart() {
    const c = chartEl;
    if (!c) return close();
    const cats = chartCats.map((x, i) => x.trim() || `Item ${i + 1}`);
    const series = chartSeries.map((s, i) => ({ name: s.name.trim() || `Series ${i + 1}`, color: s.color, values: cats.map((_, j) => {
      const n = parseFloat(String(s.values[j] ?? '').replace(/,/g, ''));
      return Number.isFinite(n) ? n : 0;
    }) }));
    ed.exec('Edit chart data', C.updateElements(ed.ref, [c.id], { categories: cats, series }));
    close();
  }
  const SERIES_COLORS = ['theme:accent1', 'theme:accent2', 'theme:accent3', 'theme:accent4', 'theme:accent5', 'theme:accent6'];

  async function pasteChartTsv(e: ClipboardEvent) {
    const t = e.clipboardData?.getData('text/plain') ?? '';
    if (!t.includes('\t')) return;
    e.preventDefault();
    const rows = t.trim().split(/\r?\n/).map((r) => r.split('\t'));
    if (rows.length < 2) return;
    const head = rows[0].slice(1);
    chartCats = rows.slice(1).map((r) => r[0]);
    chartSeries = head.map((h, i) => ({ name: h, color: SERIES_COLORS[i % 6], values: rows.slice(1).map((r) => r[i + 1] ?? '') }));
  }

  /* ------------------------------------------------------------ report */
  const issues = $derived<FidelityIssue[]>(d?.kind === 'report' ? d.data?.issues ?? [] : []);
  const sevLabel = { info: 'Note', warning: 'Changed', loss: 'Lost' };

  /* -------------------------------------------------------------- perf */
  const perf = $derived.by(() => {
    if (d?.kind !== 'perf') return null;
    const s = perfSamples();
    const ex = s.map((x) => x.execMs);
    const fr = s.map((x) => x.frameMs);
    const frames = showMeter.frames;
    return {
      count: s.length,
      execP50: percentile(ex, 50),
      execP95: percentile(ex, 95),
      frameP50: percentile(fr, 50),
      frameP95: percentile(fr, 95),
      recent: s.slice(-12).reverse(),
      mem: memoryUsage(),
      showFrames: frames.length,
      showP95: percentile(frames, 95),
      dom: document.getElementsByTagName('*').length,
      slides: ed.doc.slides.length,
      elements: ed.doc.slides.reduce((a, x) => a + x.elements.length, 0),
    };
  });

  const shortcuts: [string, string][] = [
    ['New slide', `${MOD}M`],
    ['Duplicate', `${MOD}D`],
    ['Undo / redo', `${MOD}Z / ${MOD}Y (or ${MOD}Shift+Z)`],
    ['Cut / copy / paste', `${MOD}X / ${MOD}C / ${MOD}V`],
    ['Select all', `${MOD}A`],
    ['Delete', 'Delete or Backspace'],
    ['Group / ungroup', `${MOD}Alt+G / ${MOD}Alt+Shift+G`],
    ['Bring forward / send backward', `${MOD}↑ / ${MOD}↓ (Shift: to front/back)`],
    ['Nudge', 'Arrow keys (Shift: 10 px)'],
    ['Edit text of selected shape', 'Enter or start typing'],
    ['Stop editing / deselect', 'Esc'],
    ['Next object', 'Tab / Shift+Tab'],
    ['Bold / italic / underline', `${MOD}B / ${MOD}I / ${MOD}U`],
    ['Link', `${MOD}K`],
    ['Align left / centre / right', `${MOD}Shift+L / E / R`],
    ['Bulleted / numbered list', `${MOD}Shift+8 / ${MOD}Shift+7`],
    ['Bigger / smaller text', `${MOD}Shift+. / ${MOD}Shift+,`],
    ['Zoom in / out / fit', `${MOD}+ / ${MOD}- / ${MOD}0`],
    ['Present from current slide', `${MOD}Enter`],
    ['Present from start', `${MOD}Shift+Enter`],
    ['Presenter view', `${MOD}Alt+Enter`],
    ['Save a version', `${MOD}S`],
    ['Print', `${MOD}P`],
    ['Keyboard shortcuts', `${MOD}/`],
    ['Slideshow: next / previous', '→ ↓ Space PageDown / ← ↑ PageUp'],
    ['Slideshow: first / last / go to', 'Home / End / number + Enter'],
    ['Slideshow: black / white screen', 'B / W'],
    ['Slideshow: exit', 'Esc'],
    ['Draw shape: square / straight line', 'Shift while dragging'],
    ['Rotate in 15° steps', 'Shift while rotating'],
    ['Resize from centre', 'Alt while resizing'],
  ];

  function onkey(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      e.stopPropagation();
      close();
    }
  }
  const fmtDate = (s: string) => {
    try {
      return new Date(s).toLocaleString();
    } catch {
      return s;
    }
  };
  const focusFirst = (node: HTMLElement) => {
    queueMicrotask(() => node.querySelector<HTMLElement>('input, select, textarea, button.primary')?.focus());
  };
</script>

{#if d}
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="scrim" onpointerdown={(e) => e.target === e.currentTarget && close()} onkeydown={onkey}>
    <div class="dialog" class:wide={d.kind === 'chartData' || d.kind === 'shortcuts' || d.kind === 'about' || d.kind === 'report'} role="dialog" aria-modal="true" aria-labelledby="dlg-title" data-testid="dialog-{d.kind}" use:focusFirst>
      <header>
        <h2 id="dlg-title">{d.kind === 'report' ? d.data?.title ?? titles.report : d.kind === 'rename' && d.data?.layoutId ? 'Rename layout' : titles[d.kind]}</h2>
        <button class="icon-btn" aria-label="Close" onclick={close}><Icon name="close" /></button>
      </header>

      <div class="content">
        {#if d.kind === 'pageSetup'}
          <label class="field">
            <span>Slide size</span>
            <select class="input" bind:value={sizeId} data-testid="page-size">
              {#each SLIDE_SIZES as s}<option value={s.id}>{s.label}</option>{/each}
              <option value="custom">Custom</option>
            </select>
          </label>
          {#if sizeId === 'custom'}
            <div class="row">
              <label class="field"><span>Width</span><input class="input" type="number" step="0.1" value={Math.round(toUnit(cw) * 100) / 100} data-testid="page-w" onchange={(e) => (cw = fromUnit(parseFloat((e.target as HTMLInputElement).value) || 0))} /></label>
              <label class="field"><span>Height</span><input class="input" type="number" step="0.1" value={Math.round(toUnit(ch) * 100) / 100} data-testid="page-h" onchange={(e) => (ch = fromUnit(parseFloat((e.target as HTMLInputElement).value) || 0))} /></label>
              <label class="field"><span>Units</span><select class="input" bind:value={unit}><option value="in">inches</option><option value="cm">cm</option><option value="px">pixels</option></select></label>
            </div>
          {/if}
          <label class="check"><input type="checkbox" bind:checked={scaleContent} /> Scale existing content to the new size</label>
          <p class="muted">Slides are measured at 96 pixels per inch. The size is stored in the file and used for PPTX, ODP and PDF.</p>
        {:else if d.kind === 'link'}
          <form onsubmit={(e) => { e.preventDefault(); applyLink(); }}>
            <label class="field">
              <span>Web address, e-mail or slide (e.g. slide=3)</span>
              <input class="input" bind:value={url} placeholder="https://example.com" data-testid="link-url" />
            </label>
            {#if linkErr}<p class="error">{linkErr}</p>{/if}
            <p class="muted">{ed.editing ? 'The link is applied to the selected text (or the word at the cursor).' : 'The link is applied to the selected objects and followed when clicked in the slideshow.'}</p>
          </form>
        {:else if d.kind === 'image-url'}
          <form onsubmit={(e) => { e.preventDefault(); A.insertImageFromUrl(url.trim()); close(); }}>
            <label class="field"><span>Image address</span><input class="input" bind:value={url} placeholder="https://…/picture.png" data-testid="image-url" /></label>
            <p class="muted">The image is copied into the presentation. Some sites block this; download the image and upload it instead.</p>
          </form>
        {:else if d.kind === 'rename'}
          <form onsubmit={(e) => { e.preventDefault(); applyRename(); }}>
            <label class="field"><span>Name</span><input class="input" bind:value={name} data-testid="rename-input" /></label>
          </form>
        {:else if d.kind === 'open'}
          {#if loading}
            <p class="muted">Loading…</p>
          {:else if !docs.length}
            <p class="muted">No presentations saved in this browser yet.</p>
          {:else}
            <ul class="list">
              {#each docs as doc (doc.id)}
                <li class:current={doc.id === ed.doc.id}>
                  <button class="list-main" onclick={() => { A.openDocument(doc.id); close(); }}>
                    <strong>{doc.title}</strong>
                    <span class="muted">{doc.slideCount} slides · {fmtDate(doc.modified)}</span>
                  </button>
                  {#if doc.id !== ed.doc.id}
                    <button class="icon-btn" title="Delete from this browser" aria-label="Delete {doc.title}" onclick={async () => { if (confirm(`Delete “${doc.title}” from this browser?`)) { await adapters().persistence.remove(doc.id); docs = docs.filter((x) => x.id !== doc.id); } }}><Icon name="trash" size={16} /></button>
                  {:else}
                    <span class="badge">Open</span>
                  {/if}
                </li>
              {/each}
            </ul>
          {/if}
          <div class="row">
            <button class="btn" onclick={() => { A.openFile(); close(); }}><Icon name="file" size={16} /> Open a file (.pptx, .odp, .json)…</button>
          </div>
        {:else if d.kind === 'versions'}
          <form class="row" onsubmit={async (e) => { e.preventDefault(); await A.saveVersion(versionLabel.trim() || 'Named version'); versionLabel = ''; refreshRevs(); }}>
            <input class="input grow" bind:value={versionLabel} placeholder="Name this version" data-testid="version-label" />
            <button class="btn primary" type="submit" data-testid="save-version">Save version</button>
          </form>
          {#if loading}
            <p class="muted">Loading…</p>
          {:else if !revs.length}
            <p class="muted">No saved versions yet. Versions are kept in this browser.</p>
          {:else}
            <ul class="list">
              {#each revs as r (r.id)}
                <li>
                  <div class="list-main static">
                    <strong>{r.label}</strong>
                    <span class="muted">{fmtDate(r.created)} · {r.slideCount} slides</span>
                  </div>
                  <button class="btn small" onclick={() => { A.restoreVersion(r.id); close(); }}>Restore</button>
                </li>
              {/each}
            </ul>
          {/if}
          <p class="muted">Restoring replaces the current content; you can undo it.</p>
        {:else if d.kind === 'report'}
          {#if !issues.length}
            <p>Everything was converted without known loss.</p>
          {:else}
            <p class="muted">What could not be carried over exactly. “Lost” means the feature is missing in the result; “Changed” means it was approximated.</p>
            <table class="report" data-testid="fidelity-report">
              <thead><tr><th>Severity</th><th>Feature</th><th>Detail</th><th>Where</th></tr></thead>
              <tbody>
                {#each issues as i}
                  <tr class={i.severity}>
                    <td><span class="sev">{sevLabel[i.severity]}</span></td>
                    <td>{i.feature}</td>
                    <td>{i.detail}</td>
                    <td>{i.slide ? `Slide ${i.slide}` : ''}{i.count && i.count > 1 ? ` ×${i.count}` : ''}</td>
                  </tr>
                {/each}
              </tbody>
            </table>
          {/if}
        {:else if d.kind === 'chartData'}
          {#if !chartEl}
            <p class="muted">The chart is no longer selected.</p>
          {:else}
            <p class="muted">Edit values, or paste a table copied from a spreadsheet (first row: series names, first column: categories).</p>
            <div class="chart-grid" onpaste={pasteChartTsv}>
              <table>
                <thead>
                  <tr>
                    <th></th>
                    {#each chartSeries as s, si}
                      <th>
                        <div class="series-head">
                          <input class="input" bind:value={s.name} aria-label="Series name" />
                          <button class="icon-btn sm" aria-label="Remove series" disabled={chartSeries.length < 2} onclick={() => (chartSeries = chartSeries.filter((_, i) => i !== si))}><Icon name="close" size={14} /></button>
                        </div>
                      </th>
                    {/each}
                    <th><button class="btn small" data-testid="chart-add-series" onclick={() => (chartSeries = [...chartSeries, { name: `Series ${chartSeries.length + 1}`, color: SERIES_COLORS[chartSeries.length % 6], values: chartCats.map(() => '0') }])}>+ Series</button></th>
                  </tr>
                </thead>
                <tbody>
                  {#each chartCats as _, ci}
                    <tr>
                      <th><input class="input" bind:value={chartCats[ci]} aria-label="Category" /></th>
                      {#each chartSeries as s}
                        <td><input class="input num" bind:value={s.values[ci]} inputmode="decimal" aria-label="{s.name} {chartCats[ci]}" data-testid="chart-cell" /></td>
                      {/each}
                      <td><button class="icon-btn sm" aria-label="Remove category" disabled={chartCats.length < 2} onclick={() => { chartCats = chartCats.filter((_, i) => i !== ci); chartSeries = chartSeries.map((s) => ({ ...s, values: s.values.filter((_, i) => i !== ci) })); }}><Icon name="close" size={14} /></button></td>
                    </tr>
                  {/each}
                </tbody>
              </table>
              <button class="btn small" data-testid="chart-add-category" onclick={() => { chartCats = [...chartCats, `Item ${chartCats.length + 1}`]; chartSeries = chartSeries.map((s) => ({ ...s, values: [...s.values, '0'] })); }}>+ Category</button>
            </div>
          {/if}
        {:else if d.kind === 'shortcuts'}
          <table class="keys">
            <tbody>
              {#each shortcuts as [a, k]}<tr><td>{a}</td><td><kbd>{k}</kbd></td></tr>{/each}
            </tbody>
          </table>
        {:else if d.kind === 'perf' && perf}
          <div class="stats" data-testid="perf-stats">
            <div><span>Slides / objects</span><strong>{perf.slides} / {perf.elements}</strong></div>
            <div><span>DOM nodes</span><strong>{perf.dom}</strong></div>
            <div><span>Edits measured</span><strong>{perf.count}</strong></div>
            <div><span>Edit command (p50 / p95)</span><strong>{perf.execP50.toFixed(1)} / {perf.execP95.toFixed(1)} ms</strong></div>
            <div><span>Edit to painted frame (p50 / p95)</span><strong>{perf.frameP50.toFixed(1)} / {perf.frameP95.toFixed(1)} ms</strong></div>
            <div><span>JS heap</span><strong>{perf.mem ? `${perf.mem.usedMB.toFixed(1)} MB used` : 'Not reported by this browser'}</strong></div>
            <div><span>Last slideshow frame time (p95)</span><strong>{perf.showFrames ? `${perf.showP95.toFixed(1)} ms over ${perf.showFrames} frames` : 'Present a slideshow to measure'}</strong></div>
          </div>
          {#if perf.recent.length}
            <table class="keys">
              <thead><tr><th>Recent edit</th><th>Command</th><th>To frame</th></tr></thead>
              <tbody>
                {#each perf.recent as s}<tr><td>{s.label}</td><td>{s.execMs.toFixed(1)} ms</td><td>{s.frameMs.toFixed(1)} ms</td></tr>{/each}
              </tbody>
            </table>
          {/if}
        {:else if d.kind === 'about'}
          <div class="about">
            <p><strong>FuzzyPeanut Presentations</strong> is a browser-based presentation editor. Everything runs locally; presentations are stored in this browser until a server adapter is configured.</p>
            <h3>Works</h3>
            <ul>
              <li>Text boxes with rich text, lists, spacing and autofit; 21 shapes; lines, arrows and connectors that stay attached; tables; column, bar, line and pie charts; images with crop.</li>
              <li>Masters and layouts with placeholders, themes, backgrounds, slide sizes, hidden slides, speaker notes.</li>
              <li>Slideshow, presenter view with timer, 6 transitions and 7 animation effects.</li>
              <li>PPTX and ODP import/export of editable objects; PDF export; printing; version history.</li>
            </ul>
            <h3>Not supported yet</h3>
            <ul>
              <li>Animations are not saved to PPTX or ODP (kept in the native file). Motion paths, emphasis effects, triggers and sounds are not available.</li>
              <li>Merged table cells, gradient and pattern fills, shadows and 3-D effects, SmartArt, video and audio, equations, WordArt.</li>
              <li>Charts are written to ODP as grouped shapes (not editable charts); PPTX charts keep their values but have no embedded spreadsheet.</li>
              <li>PDF export uses standard PDF fonts, so text can shift slightly. Nested groups are flattened to one level.</li>
              <li>Comments, sharing and live collaboration have interfaces but no server in this standalone build (collaboration only works between tabs of this browser).</li>
              <li>PowerPoint and LibreOffice compatibility has not been verified by round-trip tests in those programs; files are checked by re-importing them here.</li>
            </ul>
          </div>
        {/if}
      </div>

      <footer>
        {#if d.kind === 'pageSetup'}
          <button class="btn" onclick={close}>Cancel</button>
          <button class="btn primary" data-testid="page-apply" onclick={applyPageSetup}>Apply</button>
        {:else if d.kind === 'link'}
          {#if url}<button class="btn" onclick={() => { A.setLink(null); close(); }}>Remove link</button>{/if}
          <button class="btn" onclick={close}>Cancel</button>
          <button class="btn primary" data-testid="link-apply" onclick={applyLink}>Apply</button>
        {:else if d.kind === 'image-url'}
          <button class="btn" onclick={close}>Cancel</button>
          <button class="btn primary" disabled={!url.trim()} onclick={() => { A.insertImageFromUrl(url.trim()); close(); }}>Insert</button>
        {:else if d.kind === 'rename'}
          <button class="btn" onclick={close}>Cancel</button>
          <button class="btn primary" data-testid="rename-apply" onclick={applyRename}>OK</button>
        {:else if d.kind === 'chartData'}
          <button class="btn" onclick={close}>Cancel</button>
          <button class="btn primary" data-testid="chart-apply" onclick={applyChart}>Update chart</button>
        {:else}
          <button class="btn primary" onclick={close}>Close</button>
        {/if}
      </footer>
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
    z-index: 1000;
  }
  .dialog {
    background: var(--c-surface);
    color: var(--c-text);
    border-radius: var(--radius-md);
    box-shadow: var(--shadow-2);
    width: min(460px, calc(100vw - 32px));
    max-height: calc(100vh - 48px);
    display: flex;
    flex-direction: column;
  }
  .dialog.wide {
    width: min(760px, calc(100vw - 32px));
  }
  header {
    display: flex;
    align-items: center;
    padding: var(--sp-4) var(--sp-4) var(--sp-2) var(--sp-6);
  }
  h2 {
    margin: 0;
    flex: 1;
    font-size: var(--fs-xl);
    font-weight: 500;
  }
  .content {
    padding: var(--sp-2) var(--sp-6);
    overflow: auto;
    display: flex;
    flex-direction: column;
    gap: var(--sp-4);
    font-size: var(--fs-md);
  }
  .content form {
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
  }
  footer {
    display: flex;
    justify-content: flex-end;
    gap: var(--sp-3);
    padding: var(--sp-4) var(--sp-6);
  }
  .muted {
    margin: 0;
    font-size: var(--fs-sm);
    line-height: 1.5;
  }
  .error {
    color: var(--c-danger);
    margin: 0;
    font-size: var(--fs-sm);
  }
  .check {
    display: flex;
    gap: var(--sp-2);
    align-items: center;
  }
  .grow {
    flex: 1;
  }
  .list {
    list-style: none;
    margin: 0;
    padding: 0;
    border: 1px solid var(--c-border);
    border-radius: var(--radius-sm);
    max-height: 320px;
    overflow: auto;
  }
  .list li {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    padding-right: var(--sp-3);
    border-bottom: 1px solid var(--c-border);
  }
  .list li:last-child {
    border-bottom: 0;
  }
  .list li.current {
    background: var(--c-active);
  }
  .list-main {
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 2px;
    text-align: left;
    padding: var(--sp-3);
    border: 0;
    background: none;
    color: inherit;
    font: inherit;
    cursor: pointer;
  }
  .list-main.static {
    cursor: default;
  }
  .badge {
    font-size: var(--fs-xs);
    color: var(--c-active-text);
  }
  table {
    border-collapse: collapse;
    width: 100%;
    font-size: var(--fs-sm);
  }
  .report th,
  .report td,
  .keys td,
  .keys th {
    text-align: left;
    padding: var(--sp-2);
    border-bottom: 1px solid var(--c-border);
    vertical-align: top;
  }
  .sev {
    font-size: var(--fs-xs);
    font-weight: 600;
    padding: 1px 6px;
    border-radius: var(--radius-pill);
    background: var(--c-surface-3);
  }
  tr.loss .sev {
    background: #fce8e6;
    color: #a50e0e;
  }
  tr.warning .sev {
    background: #fef7e0;
    color: #8a5a00;
  }
  kbd {
    font-family: inherit;
    font-size: var(--fs-xs);
    background: var(--c-surface-2);
    border: 1px solid var(--c-border);
    border-radius: 3px;
    padding: 1px 5px;
  }
  .chart-grid {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    align-items: flex-start;
    overflow: auto;
  }
  .chart-grid th,
  .chart-grid td {
    padding: 2px;
  }
  .chart-grid .input {
    width: 110px;
  }
  .chart-grid .num {
    width: 90px;
    text-align: right;
  }
  .series-head {
    display: flex;
    align-items: center;
  }
  .icon-btn.sm {
    width: 24px;
    height: 24px;
  }
  .stats {
    display: grid;
    grid-template-columns: 1fr;
    gap: var(--sp-2);
  }
  .stats div {
    display: flex;
    justify-content: space-between;
    gap: var(--sp-4);
    font-size: var(--fs-sm);
    border-bottom: 1px solid var(--c-border);
    padding-bottom: var(--sp-2);
  }
  .about {
    font-size: var(--fs-sm);
    line-height: 1.5;
  }
  .about h3 {
    font-size: var(--fs-md);
    margin: var(--sp-4) 0 var(--sp-2);
  }
  .about ul {
    margin: 0;
    padding-left: 1.2em;
  }
</style>
