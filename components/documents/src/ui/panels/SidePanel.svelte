<script lang="ts">
  import { DOMSerializer } from 'prosemirror-model';
  import type { AppState } from '../../state/app.svelte';
  import type { RevisionInfo } from '../../integration/types';
  import { docFromJSON } from '../../model/document';
  import { schema } from '../../model/schema';
  import CommentCard from './CommentCard.svelte';
  import Modal from '../controls/Modal.svelte';
  import { X, Pencil } from '../icons';
  import { dateTime } from '../format';
  import { execute } from '../../commands/registry';

  let { app }: { app: AppState } = $props();

  /* ---------------- comments */
  let filter: 'open' | 'resolved' | 'all' = $state('open');
  const threads = $derived(
    app.comments.filter((c) => (filter === 'all' ? true : filter === 'open' ? !c.resolved : c.resolved)).slice().sort((a, b) => b.createdAt - a.createdAt),
  );

  /* ---------------- versions */
  let revisions: RevisionInfo[] = $state([]);
  let loadingRevs = $state(false);
  let namedOnly = $state(false);
  let preview: { rev: RevisionInfo; html: string; title: string } | null = $state(null);

  async function loadRevisions() {
    loadingRevs = true;
    try {
      await app.flushSave();
      revisions = await app.services.revisions.list(app.docId);
    } finally {
      loadingRevs = false;
    }
  }
  $effect(() => {
    if (app.rightPanel === 'history' && app.docId) void loadRevisions();
  });

  async function openPreview(info: RevisionInfo) {
    const rev = await app.services.revisions.get(info.id);
    if (!rev) return;
    const doc = docFromJSON(rev.content);
    const div = document.createElement('div');
    div.appendChild(DOMSerializer.fromSchema(schema).serializeFragment(doc.content));
    preview = { rev: info, html: div.innerHTML, title: rev.title };
  }

  async function rename(info: RevisionInfo) {
    app.dialog = {
      kind: 'prompt',
      data: {
        title: 'Name this version',
        label: 'Version name',
        value: info.name ?? '',
        confirm: 'Save',
        onSubmit: async (v: string) => {
          await app.services.revisions.rename?.(info.id, v.trim() || undefined);
          await loadRevisions();
        },
      },
    };
  }
  const panelTitle = $derived(app.rightPanel === 'review' ? 'Review changes' : app.rightPanel === 'history' ? 'Version history' : 'Comments');
  const shown = $derived(namedOnly ? revisions.filter((r) => r.name) : revisions);
</script>

<aside class="fp-side-panel" aria-label={app.rightPanel === 'comments' ? 'All comments' : panelTitle}>
  <div class="head">
    <h2>{panelTitle}</h2>
    <button type="button" class="fp-icon-btn" aria-label="Close panel" title="Close" onclick={() => (app.rightPanel = null)}><X size={18} /></button>
  </div>

  {#if app.rightPanel === 'review'}
    <div class="vh-tools review-actions" role="group" aria-label="Review navigation">
      <button type="button" class="fp-btn fp-btn-sm" disabled={!app.reviewChanges.length} onclick={() => app.navigateChange(-1)}>Previous change</button>
      <button type="button" class="fp-btn fp-btn-sm" disabled={!app.reviewChanges.length} onclick={() => app.navigateChange(1)}>Next change</button>
      {#if app.canReview}
        <button type="button" class="fp-btn fp-btn-sm" disabled={!app.reviewChanges.length} onclick={() => app.confirmAllChanges(true)}>Accept all</button>
        <button type="button" class="fp-btn fp-btn-sm" disabled={!app.reviewChanges.length} onclick={() => app.confirmAllChanges(false)}>Reject all</button>
      {/if}
    </div>
    <div class="list">
      {#each app.reviewChanges as { change, ranges } (change.id)}
        <div class="rev review-item">
          <button type="button" class="rev-main" onclick={() => app.selectChange(change.id)}>
            <strong>{change.kind === 'insertion' ? 'Insertion' : 'Deletion'}</strong>
            <span title={change.actor}>{change.actor === app.services.user.id ? 'You' : 'Collaborator'} {change.time ? ' · ' + dateTime(change.time) : ''}</span>
            {#if change.source}<span>Source author: {change.source}</span>{/if}
            <span>{ranges.map(range => app.ed?.doc.textBetween(range.from,range.to)).join(' ').slice(0,140)}</span>
          </button>
          {#if app.canReview}
            <div class="review-actions" role="group" aria-label={'Resolve ' + change.kind}>
              <button type="button" class="fp-btn fp-btn-sm" onclick={() => app.resolveChange(true,change.id)}>Accept</button>
              <button type="button" class="fp-btn fp-btn-sm" onclick={() => app.resolveChange(false,change.id)}>Reject</button>
            </div>
          {/if}
        </div>
      {:else}
        <p class="empty" role="status">No pending changes.</p>
      {/each}
    </div>
  {:else if app.rightPanel === 'comments'}
    <div class="filters" role="tablist">
      {#each [['open', 'Open'], ['resolved', 'Resolved'], ['all', 'All']] as [v, l] (v)}
        <button type="button" role="tab" aria-selected={filter === v} class:on={filter === v} onclick={() => (filter = v as typeof filter)}>{l}</button>
      {/each}
    </div>
    <div class="list">
      {#if app.draftComment && !app.inlineComments}
        <CommentCard {app} draft />
      {/if}
      {#each threads as t (t.id)}
        <CommentCard {app} thread={t} listMode />
      {:else}
        <p class="empty">{filter === 'resolved' ? 'No resolved comments.' : 'No comments yet. Select text and press Ctrl+Alt+M to add one.'}</p>
      {/each}
    </div>
  {:else}
    <div class="vh-tools">
      {#if app.services.revisions.create}<button type="button" class="fp-btn fp-btn-sm" onclick={() => execute(app, 'file.nameVersion')}>Name current version</button>{/if}
      {#if app.services.revisions.rename}<label class="fp-check"><input type="checkbox" bind:checked={namedOnly} /> Named only</label>{/if}
    </div>
    <div class="list">
      {#if loadingRevs && !revisions.length}
        <p class="empty">Loading…</p>
      {/if}
      {#each shown as r (r.id)}
        <div class="rev">
          <button type="button" class="rev-main" onclick={() => openPreview(r)}>
            <strong>{r.name ?? dateTime(r.createdAt)}</strong>
            {#if r.name}<span>{dateTime(r.createdAt)}</span>{/if}
            <span>{r.author.name}{r.auto ? ' · automatic' : ''}</span>
          </button>
          {#if app.services.revisions.rename}<button type="button" class="fp-icon-btn" title="Name this version" aria-label="Name this version" onclick={() => rename(r)}><Pencil size={16} /></button>{/if}
        </div>
      {:else}
        {#if !loadingRevs}<p class="empty">Saved revisions will appear here.</p>{/if}
      {/each}
    </div>
  {/if}
</aside>

{#if preview}
  {@const p = preview}
  <Modal title={p.rev.name ?? dateTime(p.rev.createdAt)} onclose={() => (preview = null)} width={860}>
    <p class="sub">{p.title} — saved {dateTime(p.rev.createdAt)} by {p.rev.author.name}</p>
    <div class="preview-page fp-editor">
      {@html p.html}
    </div>
    {#snippet actions()}
      <button type="button" class="fp-btn fp-btn-text" onclick={() => (preview = null)}>Close</button>
      <button
        type="button"
        class="fp-btn fp-btn-primary"
        disabled={app.readOnly}
        onclick={() => {
          void app.restoreRevision(p.rev.id);
          preview = null;
        }}>Restore this version</button
      >
    {/snippet}
  </Modal>
{/if}

<style>
  .review-actions { display: flex; flex-wrap: wrap; gap: .35rem; }
  .review-item { align-items: flex-start; flex-direction: column; }
  .review-item .review-actions { padding: 0 12px 8px; }

  .fp-side-panel {
    width: var(--fp-panel-w);
    flex: none;
    display: flex;
    flex-direction: column;
    background: var(--fp-surface);
    border-left: 1px solid var(--fp-border);
    min-height: 0;
  }
  .head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 14px 12px 10px 16px;
  }
  h2 {
    margin: 0;
    font-size: var(--fp-text-lg);
    font-weight: 400;
  }
  .filters {
    display: flex;
    gap: 6px;
    padding: 0 16px 10px;
  }
  .filters button {
    border: 1px solid var(--fp-border-strong);
    background: none;
    border-radius: 16px;
    padding: 4px 12px;
    font-size: var(--fp-text-sm);
  }
  .filters button.on {
    background: var(--fp-accent-soft);
    border-color: transparent;
    color: var(--fp-text);
  }
  .list {
    flex: 1;
    overflow: auto;
    padding: 4px 16px 24px;
    display: grid;
    align-content: start;
    gap: 10px;
  }
  .empty {
    color: var(--fp-text-muted);
    font-size: var(--fp-text-sm);
    line-height: 1.5;
  }
  .vh-tools {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0 16px 10px;
    gap: 8px;
    font-size: var(--fp-text-sm);
  }
  .rev {
    display: flex;
    align-items: center;
    gap: 4px;
    border-radius: var(--fp-radius-md);
  }
  .rev:hover {
    background: var(--fp-hover);
  }
  .rev-main {
    flex: 1;
    text-align: left;
    display: grid;
    gap: 2px;
    border: none;
    background: none;
    padding: 8px 10px;
  }
  .rev-main span {
    font-size: var(--fp-text-xs);
    color: var(--fp-text-muted);
  }
  .rev-main strong {
    font-weight: 600;
    font-size: var(--fp-text-md);
  }
  .sub {
    margin: 0;
    color: var(--fp-text-muted);
    font-size: var(--fp-text-sm);
  }
  .preview-page {
    background: #fff;
    color: #000;
    padding: 48px 56px;
    box-shadow: var(--fp-page-shadow);
    max-height: 60vh;
    overflow: auto;
    border-radius: 2px;
  }
  @media (max-width: 860px) {
    .fp-side-panel {
      position: absolute;
      right: 0;
      top: 0;
      bottom: 0;
      z-index: 30;
      box-shadow: var(--fp-shadow-2);
      max-width: 100vw;
    }
  }
</style>
