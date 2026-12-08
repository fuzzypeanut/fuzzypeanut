<script lang="ts">
  /* Small dialogs: word count, prompt, confirm, page numbers, special characters, about. */
  import Modal from '../controls/Modal.svelte';
  import { docStats } from '../../model/stats';
  import { setHeaderFooter, insertText } from '../../engine/commands';
  import { emptyHeaderFooter, type HeaderFooterSetup } from '../../model/page';
  import type { AppState, DialogState } from '../../state/app.svelte';

  let { app, dialog, onclose }: { app: AppState; dialog: DialogState; onclose: () => void } = $props();
  // svelte-ignore state_referenced_locally
  const data = (dialog.data ?? {}) as Record<string, any>;

  /* prompt */
  let promptValue = $state((data.value as string) ?? '');
  /* page numbers */
  // svelte-ignore state_referenced_locally
  const hf0 = app.ed ? (app.ed.doc.attrs.headerFooter as HeaderFooterSetup) : null;
  const findNumber = () => {
    if (!hf0) return { where: 'footer', slot: 'right', withTotal: false };
    for (const where of ['header', 'footer'] as const)
      for (const slot of ['left', 'center', 'right'] as const) if (hf0[where][slot].includes('{page}')) return { where, slot, withTotal: hf0[where][slot].includes('{pages}') };
    return { where: 'footer', slot: 'right', withTotal: false };
  };
  const found = findNumber();
  let pnWhere = $state(found.where);
  let pnSlot = $state(found.slot);
  let pnTotal = $state(found.withTotal);
  let pnFirst = $state(!(hf0?.differentFirstPage ?? false));
  let pnStart = $state(String(hf0?.startNumber ?? 1));

  const stats = $derived.by(() => {
    if (dialog.kind !== 'wordCount' || !app.ed) return null;
    const st = app.ed;
    const sel = st.selection.empty ? null : docStats(st.doc, st.selection.from, st.selection.to);
    return { total: docStats(st.doc), sel, pages: app.layout.pageCount };
  });

  function applyPageNumbers() {
    if (!hf0) return;
    const strip = (c: HeaderFooterSetup['header']) =>
      Object.fromEntries(Object.entries(c).map(([k, v]) => [k, v.replace(/\s*(Page\s*)?\{page\}(\s*of\s*\{pages\})?\s*/gi, '').trim()])) as HeaderFooterSetup['header'];
    const header = strip(hf0.header);
    const footer = strip(hf0.footer);
    (pnWhere === 'header' ? header : footer)[pnSlot as 'left'] = pnTotal ? 'Page {page} of {pages}' : '{page}';
    const start = Math.max(0, parseInt(pnStart, 10) || 1);
    const firstHeader = pnFirst ? hf0.firstHeader : strip(hf0.firstHeader);
    const firstFooter = pnFirst ? hf0.firstFooter : strip(hf0.firstFooter);
    const next: HeaderFooterSetup = {
      ...hf0,
      header,
      footer,
      startNumber: start,
      differentFirstPage: !pnFirst,
      // Showing the number on the first page: first page uses the same content as the rest.
      firstHeader: pnFirst ? emptyHeaderFooter() : firstHeader,
      firstFooter: pnFirst ? emptyHeaderFooter() : firstFooter,
    };
    onclose();
    app.run(setHeaderFooter(next));
  }

  const SPECIAL: [string, string][] = [
    ['Punctuation', '– — … · • ‹ › « » “ ” ‘ ’ ¡ ¿ § ¶ † ‡ ‰ ′ ″'],
    ['Symbols', '© ® ™ ° ± × ÷ ≈ ≠ ≤ ≥ ∞ √ ∑ ∏ ∫ ∂ ∆ µ ‰ ½ ¼ ¾ ⅓ ⅔'],
    ['Arrows', '← → ↑ ↓ ↔ ↕ ⇐ ⇒ ⇑ ⇓ ⇔ ↩ ↪ ➔ ➜ ➤'],
    ['Currency', '€ £ ¥ ¢ ₹ ₽ ₩ ₺ ₪ ₫ ₦ ₱ ₿ ¤'],
    ['Greek', 'α β γ δ ε ζ η θ ι κ λ μ ν ξ ο π ρ σ τ υ φ χ ψ ω Γ Δ Θ Λ Ξ Π Σ Φ Ψ Ω'],
    ['Shapes', '■ □ ▪ ▫ ▲ △ ▼ ▽ ◆ ◇ ○ ● ◎ ★ ☆ ✓ ✔ ✗ ✘ ☐ ☑ ☒ ♠ ♣ ♥ ♦'],
  ];
</script>

{#if dialog.kind === 'wordCount' && stats}
  <Modal title="Word count" {onclose} width={400}>
    <table class="wc">
      <tbody>
        <tr><th>Pages</th><td>{stats.pages.toLocaleString()}</td></tr>
        <tr><th>Words</th><td>{#if stats.sel}{stats.sel.words.toLocaleString()} of {/if}{stats.total.words.toLocaleString()}</td></tr>
        <tr><th>Characters</th><td>{#if stats.sel}{stats.sel.characters.toLocaleString()} of {/if}{stats.total.characters.toLocaleString()}</td></tr>
        <tr
          ><th>Characters excluding spaces</th><td
            >{#if stats.sel}{stats.sel.charactersNoSpaces.toLocaleString()} of {/if}{stats.total.charactersNoSpaces.toLocaleString()}</td
          ></tr
        >
      </tbody>
    </table>
    <label class="fp-check"
      ><input
        type="checkbox"
        checked={app.showWordCount}
        onchange={(e) => {
          app.showWordCount = (e.currentTarget as HTMLInputElement).checked;
          app.savePrefs();
        }}
      /> Display word count while typing</label
    >
    {#snippet actions()}<button type="button" class="fp-btn fp-btn-primary" onclick={onclose}>OK</button>{/snippet}
  </Modal>
{:else if dialog.kind === 'prompt'}
  <Modal
    title={data.title}
    {onclose}
    width={440}
    onsubmit={() => {
      onclose();
      data.onSubmit?.(promptValue);
    }}
  >
    <label class="fp-editor-field"><span>{data.label}</span><input class="fp-editor-input" bind:value={promptValue} /></label>
    {#snippet actions()}
      <button type="button" class="fp-btn fp-btn-text" onclick={onclose}>Cancel</button>
      <button
        type="button"
        class="fp-btn fp-btn-primary"
        onclick={() => {
          onclose();
          data.onSubmit?.(promptValue);
        }}>{data.confirm ?? 'OK'}</button
      >
    {/snippet}
  </Modal>
{:else if dialog.kind === 'confirm'}
  <Modal title={data.title} {onclose} width={440}>
    <p class="msg">{data.message}</p>
    {#snippet actions()}
      <button type="button" class="fp-btn fp-btn-text" onclick={onclose}>Cancel</button>
      {#if data.alternative}
        <button type="button" class="fp-btn" onclick={() => {onclose(); data.alternative.run();}}>{data.alternative.label}</button>
      {/if}
      <button
        type="button"
        class="fp-btn {data.danger ? 'fp-btn-danger' : 'fp-btn-primary'}"
        onclick={() => {
          onclose();
          data.onConfirm?.();
        }}>{data.confirm ?? 'OK'}</button
      >
    {/snippet}
  </Modal>
{:else if dialog.kind === 'pageNumbers'}
  <Modal title="Page numbers" {onclose} width={460} onsubmit={applyPageNumbers}>
    <fieldset class="grp">
      <legend>Position</legend>
      <label class="fp-check"><input type="radio" bind:group={pnWhere} value="header" /> Header</label>
      <label class="fp-check"><input type="radio" bind:group={pnWhere} value="footer" /> Footer</label>
    </fieldset>
    <fieldset class="grp">
      <legend>Alignment</legend>
      <label class="fp-check"><input type="radio" bind:group={pnSlot} value="left" /> Left</label>
      <label class="fp-check"><input type="radio" bind:group={pnSlot} value="center" /> Center</label>
      <label class="fp-check"><input type="radio" bind:group={pnSlot} value="right" /> Right</label>
    </fieldset>
    <label class="fp-check"><input type="checkbox" bind:checked={pnTotal} /> Show as “Page X of Y”</label>
    <label class="fp-check"><input type="checkbox" bind:checked={pnFirst} /> Show on first page</label>
    <label class="fp-editor-field start"><span>Start at</span><input class="fp-editor-input" inputmode="numeric" bind:value={pnStart} /></label>
    {#snippet actions()}
      <button type="button" class="fp-btn fp-btn-text" onclick={onclose}>Cancel</button>
      <button type="button" class="fp-btn fp-btn-primary" onclick={applyPageNumbers}>Apply</button>
    {/snippet}
  </Modal>
{:else if dialog.kind === 'specialChars'}
  <Modal title="Special characters" {onclose} width={560}>
    {#each SPECIAL as [name, chars] (name)}
      <section>
        <h3>{name}</h3>
        <div class="chars">
          {#each chars.split(' ') as ch (ch)}
            <button type="button" class="ch" title="Insert {ch}" onclick={() => app.run(insertText(ch), false)}>{ch}</button>
          {/each}
        </div>
      </section>
    {/each}
    {#snippet actions()}<button type="button" class="fp-btn fp-btn-primary" onclick={onclose}>Done</button>{/snippet}
  </Modal>
{:else if dialog.kind === 'about'}
  <Modal title="About Documents" {onclose} width={480}>
    <p class="msg"><strong>FuzzyPeanut Documents</strong> {__APP_VERSION__}</p>
    <p class="msg">A paginated word processor for the FuzzyPeanut groupware suite. Documents in this standalone build are stored in this browser.</p>
    <p class="hint">
      Built with Svelte, ProseMirror (MIT), prosemirror-tables (MIT) and Lucide icons (ISC). All components are free for self-hosted commercial use.
    </p>
    {#snippet actions()}<button type="button" class="fp-btn fp-btn-primary" onclick={onclose}>Close</button>{/snippet}
  </Modal>
{/if}

<style>
  .wc {
    width: 100%;
    border-collapse: collapse;
  }
  .wc th {
    text-align: left;
    font-weight: 400;
    padding: 8px 0;
    color: var(--fp-text);
  }
  .wc td {
    text-align: right;
    font-weight: 600;
  }
  .wc tr + tr {
    border-top: 1px solid var(--fp-border);
  }
  .msg {
    margin: 0;
    line-height: 1.5;
  }
  .hint {
    margin: 0;
    color: var(--fp-text-muted);
    font-size: var(--fp-text-sm);
    line-height: 1.5;
  }
  .grp {
    border: none;
    margin: 0;
    padding: 0;
    display: flex;
    gap: 20px;
    flex-wrap: wrap;
  }
  .grp legend {
    font-size: var(--fp-text-sm);
    font-weight: 600;
    color: var(--fp-text-muted);
    padding: 0;
    margin-bottom: 8px;
  }
  .start {
    max-width: 120px;
  }
  h3 {
    margin: 0 0 6px;
    font-size: var(--fp-text-sm);
    color: var(--fp-text-muted);
  }
  .chars {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
  }
  .ch {
    width: 34px;
    height: 34px;
    border: 1px solid var(--fp-border);
    background: var(--fp-surface);
    border-radius: 4px;
    font-size: 16px;
  }
  .ch:hover {
    background: var(--fp-hover);
    border-color: var(--fp-accent);
  }
</style>
