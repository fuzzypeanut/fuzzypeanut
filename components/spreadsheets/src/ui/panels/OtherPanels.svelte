<script lang="ts">
  import type { App } from '../state.svelte';
  import type { Revision } from '../../services/types';
  import { parseRangeRef, rangeText } from '../../model/a1';
  import { cellName } from '../../engine/types';

  let { app, kind }: { app: App; kind: 'comments' | 'history' | 'names' } = $props();

  // ------------------------------------------------------------ comments
  let draft = $state('');
  let replies = $state<Record<string, string>>({});
  let showResolved = $state(false);
  const threads = $derived.by(() => {
    void app.version;
    return app.sheet.meta.comments.filter((t) => showResolved || !t.resolved).slice().sort((a, b) => a.row - b.row || a.col - b.col);
  });
  function addComment() {
    const d = app.commentDraft;
    if (!d || !draft.trim()) return;
    app.comments().add(app.sheetId, d.row, d.col, draft.trim());
    draft = '';
    app.commentDraft = null;
  }

  // ------------------------------------------------------------ history
  let revisions = $state<Revision[]>([]);
  let label = $state('');
  async function loadRevs() {
    if (app.docId) revisions = await app.services.revisions.list(app.docId);
  }
  $effect(() => {
    if (kind === 'history') loadRevs();
  });

  // ------------------------------------------------------------ names
  let nName = $state('');
  let nRange = $state('');
  let nErr = $state('');
  let editing = $state<string | null>(null);
  $effect(() => {
    if (kind === 'names' && !editing) nRange = rangeText(app.primary, app.sheet.name);
  });
  const names = $derived(app.namedRanges());
  function saveName() {
    const ref = parseRangeRef(nRange);
    if (!ref) return (nErr = 'Enter a range such as Sheet1!A1:B10.');
    const sid = ref.sheet ? app.wb.sheetIdByName(ref.sheet) : app.sheetId;
    if (!sid) return (nErr = `There is no sheet named "${ref.sheet}".`);
    const e = app.defineName(nName, ref.rect, sid, editing ?? undefined);
    if (e) return (nErr = e);
    nName = '';
    nErr = '';
    editing = null;
  }
</script>

{#if kind === 'comments'}
  {#if app.commentDraft}
    <div class="card new">
      <div class="where">New comment on {cellName(app.commentDraft.row, app.commentDraft.col)}</div>
      <!-- svelte-ignore a11y_autofocus -->
      <textarea rows="3" bind:value={draft} placeholder="Add a comment" autofocus data-testid="comment-input"></textarea>
      <div class="acts">
        <button class="btn" onclick={() => (app.commentDraft = null)}>Cancel</button>
        <button class="btn primary" disabled={!draft.trim()} onclick={addComment} data-testid="comment-save">Comment</button>
      </div>
    </div>
  {:else}
    <button class="btn" disabled={app.access === 'viewer'} onclick={() => app.addComment()}>+ Comment on {cellName(app.sel.active.row, app.sel.active.col)}</button>
  {/if}
  <label class="check"><input type="checkbox" bind:checked={showResolved} /> Show resolved</label>
  {#if !threads.length}<p class="muted">No comments on this sheet.</p>{/if}
  {#each threads as t (t.id)}
    <div class="card" class:resolved={t.resolved}>
      <button class="where link" onclick={() => app.selectCell(t.row, t.col)}>{cellName(t.row, t.col)}</button>
      {#each t.messages as m (m.id)}
        <div class="msg"><b>{m.author}</b> <span class="time">{new Date(m.time).toLocaleString()}</span><div>{m.text}</div></div>
      {/each}
      {#if !t.resolved && app.access !== 'viewer'}
        <div class="reply">
          <input class="text" placeholder="Reply" bind:value={replies[t.id]} onkeydown={(e) => {
            if (e.key === 'Enter' && replies[t.id]?.trim()) {
              app.comments().reply(app.sheetId, t.id, replies[t.id].trim());
              replies[t.id] = '';
            }
          }} />
        </div>
      {/if}
      <div class="acts">
        <button class="btn" disabled={app.access === 'viewer'} onclick={() => app.comments().setResolved(app.sheetId, t.id, !t.resolved)}>{t.resolved ? 'Reopen' : 'Resolve'}</button>
        <button class="btn" disabled={app.access === 'viewer'} onclick={() => app.comments().remove(app.sheetId, t.id)}>Delete</button>
      </div>
    </div>
  {/each}
{:else if kind === 'history'}
  {#if !app.services.native}<div class="row">
    <input class="text" placeholder="Name this version" bind:value={label} />
    <button class="btn" onclick={async () => { await app.saveRevision(label); label = ''; loadRevs(); }}>Save version</button>
  </div>
  <p class="muted">Versions are stored on this device by the local adapter. Restoring keeps a copy of the current state first.</p>
  {:else}<p class="muted">Restoring creates a new workbook revision.</p>{/if}
  {#each revisions as r (r.id)}
    <div class="card">
      <b>{r.label}</b>
      <span class="time">{new Date(r.createdAt).toLocaleString()} · {r.author}</span>
      <div class="acts">
        <button class="btn" disabled={app.readOnly} onclick={() => (app.dialog = { kind: 'confirm', title: 'Restore this version?', message: `The spreadsheet will be replaced by the version from ${new Date(r.createdAt).toLocaleString()}. The current state is saved as a version first.`, okLabel: 'Restore', ok: () => app.restoreRevision(r).then(loadRevs) })}>Restore</button>
      </div>
    </div>
  {/each}
  {#if !revisions.length}<p class="muted">No saved versions yet. Versions are created when you edit and when you save one here.</p>{/if}
{:else}
  <div class="form">
    <label class="field">Name<input bind:value={nName} placeholder="e.g. Sales" data-testid="name-input" /></label>
    <label class="field">Range<input bind:value={nRange} data-testid="name-range" /></label>
    {#if nErr}<div class="err">{nErr}</div>{/if}
    <div class="acts">
      {#if editing}<button class="btn" onclick={() => { editing = null; nName = ''; nErr = ''; }}>Cancel</button>{/if}
      <button class="btn primary" disabled={app.readOnly || !nName.trim()} onclick={saveName} data-testid="name-save">{editing ? 'Update' : 'Add named range'}</button>
    </div>
  </div>
  {#each names as n (n.name)}
    <div class="card">
      <button class="link" onclick={() => app.goTo(n.name)}><b>{n.name}</b></button>
      <span class="time">{rangeText(n.rect, app.wb.sheetNameById(n.sheetId))}</span>
      <div class="acts">
        <button class="btn" disabled={app.readOnly} onclick={() => { editing = n.name; nName = n.name; nRange = rangeText(n.rect, app.wb.sheetNameById(n.sheetId)); }}>Edit</button>
        <button class="btn" disabled={app.readOnly} onclick={() => app.deleteName(n.name)}>Delete</button>
      </div>
    </div>
  {/each}
  {#if !names.length}<p class="muted">No named ranges. Type a name in the name box to create one quickly.</p>{/if}
{/if}

<style>
  .card {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    padding: var(--space-4);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-md);
    font-size: var(--text-sm);
  }
  .card.new {
    border-color: var(--color-primary);
  }
  .card.resolved {
    opacity: 0.6;
  }
  .card textarea {
    border: 1px solid var(--color-border);
    border-radius: var(--radius-sm);
    padding: var(--space-2);
    resize: vertical;
    background: var(--color-bg);
  }
  .where {
    color: var(--color-text-muted);
  }
  .msg div {
    margin-top: 2px;
    white-space: pre-wrap;
  }
  .time {
    color: var(--color-text-muted);
    font-size: var(--text-xs);
  }
  .acts {
    display: flex;
    justify-content: flex-end;
    gap: var(--space-2);
  }
  .acts .btn {
    height: 30px;
    padding: 0 var(--space-4);
  }
  .row {
    display: flex;
    gap: var(--space-2);
  }
  .row input {
    flex: 1;
    min-width: 0;
  }
  .muted {
    color: var(--color-text-muted);
    font-size: var(--text-sm);
  }
  .link {
    border: 0;
    background: none;
    padding: 0;
    color: var(--color-primary);
    cursor: pointer;
    text-align: left;
  }
  .form {
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
  }
  .err {
    color: var(--color-danger);
    font-size: var(--text-sm);
  }
  .reply input {
    width: 100%;
  }
</style>
