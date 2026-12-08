<script lang="ts">
  import type { App } from './state.svelte';
  import Modal from './Modal.svelte';
  import FindReplace from './FindReplace.svelte';
  import SortDialog from './SortDialog.svelte';
  import { EXAMPLES } from '../examples/examples';
  import { FUNCTIONS } from '../engine/functions/registry';
  import type { DocumentInfo } from '../services/types';
  import { MOD } from './menus';

  let { app }: { app: App } = $props();
  let value = $state('');
  let error = $state('');
  let docs = $state<DocumentInfo[]>([]);
  let fnQuery = $state('');

  $effect(() => {
    const d = app.dialog;
    error = '';
    if (d?.kind === 'prompt') value = d.value;
    if (d?.kind === 'note') value = d.text;
    if (d?.kind === 'open') app.services.persistence.list().then((l) => (docs = l));
  });

  function close() {
    app.dialog = null;
    app.focusGrid();
  }

  const fns = $derived([...FUNCTIONS.values()].filter((f) => !fnQuery || f.name.includes(fnQuery.toUpperCase()) || f.description.toLowerCase().includes(fnQuery.toLowerCase())).sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name)));

  const SHORTCUTS: [string, string][] = [
    ['Move / extend selection', 'Arrows / Shift+Arrows'],
    ['Jump to data edge', `${MOD}Arrow`],
    ['Edit cell', 'Enter or F2'],
    ['Commit and move down / right', 'Enter / Tab'],
    ['Fill selection with entry', `${MOD}Enter`],
    ['New line in cell', 'Alt+Enter'],
    ['Toggle absolute reference', 'F4'],
    ['Cancel editing', 'Esc'],
    ['Copy / Cut / Paste', `${MOD}C / ${MOD}X / ${MOD}V`],
    ['Paste values only', `${MOD}Shift+V`],
    ['Undo / Redo', `${MOD}Z / ${MOD}Y`],
    ['Bold / Italic / Underline', `${MOD}B / ${MOD}I / ${MOD}U`],
    ['Strikethrough', `${MOD}5`],
    ['Clear formatting', `${MOD}\\`],
    ['Fill down / right', `${MOD}D / ${MOD}R`],
    ['Insert date / time', `${MOD}; / ${MOD}Shift+;`],
    ['Select all / column / row', `${MOD}A / ${MOD}Space / Shift+Space`],
    ['Find / Find and replace', `${MOD}F / ${MOD}H`],
    ['Previous / next sheet', `${MOD}PageUp / ${MOD}PageDown`],
    ['Insert sheet', 'Shift+F11'],
    ['Insert note', 'Shift+F2'],
    ['Show formulas', `${MOD}\``],
    ['Zoom', `${MOD}Mouse wheel`],
    ['Number / currency / percent format', `${MOD}Shift+1 / 4 / 5`],
  ];
</script>

{#if app.dialog}
  {@const d = app.dialog}
  {#if d.kind === 'find'}
    <FindReplace {app} replace={d.replace} />
  {:else if d.kind === 'sort'}
    <SortDialog {app} />
  {:else if d.kind === 'prompt'}
    <Modal title={d.title} onclose={close}>
      <label class="field">{d.label}<input data-testid="prompt-input" bind:value onkeydown={(e) => {
        if (e.key === 'Enter') {
          const r = d.ok(value);
          if (r) error = r;
          else close();
        }
      }} /></label>
      {#if error}<div class="err" role="alert">{error}</div>{/if}
      {#snippet actions()}
        <button class="btn" onclick={close}>Cancel</button>
        <button class="btn primary" data-testid="prompt-ok" onclick={() => {
          const r = d.ok(value);
          if (r) error = r;
          else close();
        }}>OK</button>
      {/snippet}
    </Modal>
  {:else if d.kind === 'confirm'}
    <Modal title={d.title} onclose={close}>
      <p>{d.message}</p>
      {#snippet actions()}
        <button class="btn" onclick={close}>Cancel</button>
        <button class="btn primary" data-testid="confirm-ok" onclick={() => { const ok = d.ok; close(); ok(); }}>{d.okLabel}</button>
      {/snippet}
    </Modal>
  {:else if d.kind === 'message'}
    <Modal title={d.title} onclose={close}>
      <p class="pre">{d.message}</p>
      {#snippet actions()}<button class="btn primary" onclick={close}>OK</button>{/snippet}
    </Modal>
  {:else if d.kind === 'note'}
    <Modal title="Note for {app.nameBoxText()}" onclose={close}>
      <label class="field">Note<textarea rows="5" data-testid="note-input" bind:value></textarea></label>
      {#snippet actions()}
        {#if d.text}<button class="btn" onclick={() => { const { row, col } = d; close(); app.setNote(row, col, ''); }}>Delete note</button>{/if}
        <button class="btn" onclick={close}>Cancel</button>
        <button class="btn primary" onclick={() => { const { row, col } = d; const v = value; close(); app.setNote(row, col, v); }}>Save</button>
      {/snippet}
    </Modal>
  {:else if d.kind === 'open'}
    <Modal title="Open a spreadsheet" onclose={close} width={560}>
      {#if !docs.length}<p>No spreadsheets saved on this device yet.</p>{/if}
      <ul class="docs">
        {#each docs as doc}
          <li>
            <button class="doc" onclick={async () => { close(); await app.flushSave(); if (app.saving==='saved') { if (app.services.navigateWorkbook) app.services.navigateWorkbook(doc.id); else await app.openDocument(doc.id); } }}>
              <b>{doc.title}</b>
              <span>{doc.updatedAt ? new Date(doc.updatedAt).toLocaleString() : ''}{doc.id === app.docId ? ' · open now' : ''}</span>
            </button>
            {#if doc.id !== app.docId}
              <button class="btn" onclick={async () => { await app.services.persistence.remove(doc.id); docs = await app.services.persistence.list(); }}>Delete</button>
            {/if}
          </li>
        {/each}
      </ul>
      {#snippet actions()}
        <button class="btn" onclick={() => (app.dialog = { kind: 'examples' })}>Examples…</button>
        <button class="btn primary" onclick={() => { close(); app.newDocument(); }}>New spreadsheet</button>
      {/snippet}
    </Modal>
  {:else if d.kind === 'examples'}
    <Modal title="Example workbooks" onclose={close} width={560}>
      <ul class="docs">
        {#each EXAMPLES as ex}
          <li><button class="doc" onclick={() => app.openExample(ex.id)}><b>{ex.title}</b><span>{ex.description}</span></button></li>
        {/each}
      </ul>
    </Modal>
  {:else if d.kind === 'import'}
    <Modal title="Import {d.file.name}" onclose={close}>
      <p>How should this file be imported?</p>
      {#snippet actions()}
        <button class="btn" onclick={close}>Cancel</button>
        <button class="btn" disabled={app.readOnly} onclick={() => { const f = d.file; app.dialog = null; app.importFile(f, 'insert'); }}>Insert as new sheets</button>
        <button class="btn primary" onclick={() => { const f = d.file; app.dialog = null; app.importFile(f, 'new'); }}>Open as new spreadsheet</button>
      {/snippet}
    </Modal>
  {:else if d.kind === 'report'}
    <Modal title={d.title} onclose={close} width={560}>
      {#if d.report.lost.length}
        <h3>Not preserved</h3>
        <ul class="list" data-testid="report-lost">{#each d.report.lost as l}<li>{l}</li>{/each}</ul>
      {/if}
      {#if d.report.notes.length}
        <h3>Notes</h3>
        <ul class="list">{#each d.report.notes as l}<li>{l}</li>{/each}</ul>
      {/if}
      {#snippet actions()}
        {#if d.proceed}
          <button class="btn" onclick={close}>Cancel</button>
          <button class="btn primary" onclick={()=>{const proceed=d.proceed;close();void proceed?.();}}>Continue import</button>
        {:else}<button class="btn primary" onclick={close}>OK</button>{/if}
      {/snippet}
    </Modal>
  {:else if d.kind === 'shortcuts'}
    <Modal title="Keyboard shortcuts" onclose={close} width={560}>
      <table class="kb">
        <tbody>{#each SHORTCUTS as [a, k]}<tr><td>{a}</td><td><kbd>{k}</kbd></td></tr>{/each}</tbody>
      </table>
    </Modal>
  {:else if d.kind === 'functions'}
    <Modal title="Function list ({FUNCTIONS.size})" onclose={close} width={640}>
      <input class="text" placeholder="Search functions" bind:value={fnQuery} aria-label="Search functions" />
      <table class="fns">
        <tbody>
          {#each fns as f}
            <tr><td>{f.category}</td><td><code>{f.syntax}</code><div>{f.description}</div></td></tr>
          {/each}
        </tbody>
      </table>
    </Modal>
  {:else if d.kind === 'about'}
    <Modal title="Supported features and limits" onclose={close} width={620}>
      <p>FuzzyPeanut Spreadsheets calculates {FUNCTIONS.size} functions with dependency tracking, circular-reference detection and dynamic arrays. Unsupported functions show <code>#NAME?</code> rather than a guessed value.</p>
      <h3>Not available in this version</h3>
      <ul class="list">
        <li>Pivot tables and advanced chart types (combo, histogram, geo, waterfall, trendlines).</li>
        <li>Iterative calculation for intentional circular references.</li>
        <li>Spill-range references (<code>A1#</code>), LAMBDA/LET and other newer array helpers.</li>
        <li>Rich text inside a cell, images, hyperlinks, protected ranges and print layout.</li>
        <li>XLSX charts, pivot tables, macros and threaded comments are not imported or exported (a report lists what was dropped).</li>
        <li>{app.services.native ? "Sharing and workbook discussions use FuzzyPeanut access permissions." : "The standalone development adapter sends edits between tabs on one device."}</li>
      </ul>
      <p>See <code>docs/UNSUPPORTED.md</code> in the source for the full list.</p>
    </Modal>
  {/if}
{/if}

<style>
  .err {
    color: var(--color-danger);
    font-size: var(--text-sm);
  }
  p {
    margin: 0;
    line-height: 1.5;
  }
  .pre {
    white-space: pre-wrap;
  }
  h3 {
    margin: var(--space-2) 0 0;
    font-size: var(--text-md);
  }
  .list {
    margin: 0;
    padding-left: var(--space-6);
    line-height: 1.6;
  }
  .docs {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .docs li {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    border-bottom: 1px solid var(--color-border);
  }
  .doc {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 2px;
    border: 0;
    background: none;
    padding: var(--space-4) var(--space-2);
    cursor: pointer;
    text-align: left;
  }
  .doc:hover {
    background: var(--color-hover);
  }
  .doc span {
    font-size: var(--text-sm);
    color: var(--color-text-muted);
  }
  .kb,
  .fns {
    border-collapse: collapse;
    width: 100%;
    font-size: var(--text-sm);
  }
  .kb td,
  .fns td {
    padding: var(--space-2) var(--space-3);
    border-bottom: 1px solid var(--color-border);
    vertical-align: top;
  }
  .fns td:first-child {
    color: var(--color-text-muted);
    width: 90px;
  }
  .fns div {
    color: var(--color-text-muted);
  }
  kbd {
    font-family: var(--font-mono);
    background: var(--color-surface-2);
    padding: 1px 6px;
    border-radius: var(--radius-sm);
  }
</style>
