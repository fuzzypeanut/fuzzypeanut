<script lang="ts">
  import Modal from '../controls/Modal.svelte';
  import type { DocumentSummary } from '../../model/document';
  import type { AppState } from '../../state/app.svelte';
  import { FileText, FilePlus, Upload } from '../icons';
  import { timeAgo } from '../format';
  import { execute } from '../../commands/registry';

  let { app, onclose }: { app: AppState; onclose: () => void } = $props();
  let docs: DocumentSummary[] = $state([]);
  let loaded = $state(false);
  let q = $state('');
  const shown = $derived(docs.filter((d) => d.title.toLowerCase().includes(q.trim().toLowerCase())));

  $effect(() => {
    void app.flushSave().then(() =>
      app.services.documents.list().then((d) => {
        docs = d;
        loaded = true;
      }),
    );
  });

  function open(id: string) {
    onclose();
    if (id !== app.docId) void app.openDocument(id);
  }
</script>

<Modal title="Open a document" {onclose} width={640}>
  <input class="fp-editor-input" placeholder="Search documents" aria-label="Search documents" bind:value={q} />
  <div class="start">
    <button type="button" class="tile" onclick={() => (onclose(), app.newDocument())}><FilePlus size={20} /> Blank document</button>
    {#if !app.services.native}<button type="button" class="tile" onclick={() => (onclose(), app.newFromSample())}><FileText size={20} /> Sample report</button>{/if}
    <button type="button" class="tile" onclick={() => (onclose(), execute(app, 'file.import'))}><Upload size={20} /> Import a file…</button>
  </div>
  <ul class="docs" aria-label="Documents">
    {#each shown as d (d.id)}
      <li>
        <button type="button" class:current={d.id === app.docId} onclick={() => open(d.id)}>
          <FileText size={18} />
          <span class="t">{d.title}</span>
          <span class="m">{d.id === app.docId ? 'Open now' : `Edited ${timeAgo(d.updatedAt)}`}</span>
        </button>
      </li>
    {:else}
      <li class="empty">{loaded ? (q ? 'No documents match your search.' : 'No documents yet.') : 'Loading…'}</li>
    {/each}
  </ul>
</Modal>

<style>
  .start {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
  }
  .tile {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    border: 1px solid var(--fp-border);
    background: var(--fp-surface);
    border-radius: var(--fp-radius-md);
    padding: 10px 14px;
  }
  .tile:hover {
    border-color: var(--fp-accent);
    background: var(--fp-hover);
  }
  .docs {
    list-style: none;
    margin: 0;
    padding: 0;
    max-height: 50vh;
    overflow: auto;
    border-top: 1px solid var(--fp-border);
  }
  .docs button {
    display: grid;
    grid-template-columns: 20px 1fr auto;
    gap: 12px;
    align-items: center;
    width: 100%;
    padding: 10px 8px;
    border: none;
    background: none;
    text-align: left;
    border-bottom: 1px solid var(--fp-border);
    color: var(--fp-accent);
  }
  .docs button:hover {
    background: var(--fp-hover);
  }
  .docs button.current {
    background: var(--fp-active);
  }
  .t {
    color: var(--fp-text);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .m {
    color: var(--fp-text-muted);
    font-size: var(--fp-text-sm);
  }
  .empty {
    padding: 16px 8px;
    color: var(--fp-text-muted);
  }
</style>
