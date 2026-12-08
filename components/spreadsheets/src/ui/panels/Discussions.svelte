<script lang="ts">
  import {onMount} from 'svelte';
  import type {App} from '../state.svelte';
  import type {DiscussionChange, DiscussionThread, DiscussionsService} from '../../services/types';
  import {rangeText} from '../../model/a1';
  import {cellName} from '../../engine/types';

  let {app,service}:{app:App;service:DiscussionsService}=$props();
  let threads=$state<DiscussionThread[]>([]);
  let replies=$state<Record<string,string>>({});
  let draft=$state('');
  let actor=$state('');
  let error=$state('');
  let busy=$state(false);
  let showResolved=$state(false);

  onMount(()=>{
    void app.services.identity.currentUser().then(user=>actor=user.id);
    void refresh();
  });

  async function refresh() {
    try {threads=await service.list(app.docId,app.sheetId);}
    catch {error='Could not load discussions.';}
  }

  async function submit(change:DiscussionChange) {
    if (busy) return;
    error='';
    busy=true;
    try {
      await service.change(app.docId,change);
      if (change.action==='add') {draft='';app.commentDraft=null;}
      if (change.action==='reply') replies[change.thread]='';
      await refresh();
    } catch {error='Could not save the discussion. Your access may have changed.';}
    finally {busy=false;}
  }
</script>

{#if error}<p role="alert">{error}</p>{/if}
{#if app.commentDraft && app.access!=='viewer'}
  {@const anchor=app.commentDraft.anchor}
  <form onsubmit={event=>{event.preventDefault();void submit({action:'add',sheet:app.sheetId,anchor,text:draft});}}>
    <label>Comment on {rangeText(anchor)}
      <textarea rows="3" maxlength="2048" bind:value={draft} required></textarea>
    </label>
    <button type="button" onclick={()=>{app.commentDraft=null;}}>Cancel</button>
    <button class="primary" disabled={busy || !draft.trim()}>Post comment</button>
  </form>
{:else if app.access!=='viewer'}
  <button onclick={()=>app.addComment()}>Comment on {rangeText(app.primary)}</button>
{/if}
<div class="controls">
  <label><input type="checkbox" bind:checked={showResolved}> Show resolved</label>
  <button onclick={refresh}>Refresh</button>
</div>
{#if !threads.length}<p>No discussions on this sheet.</p>{/if}
{#each threads.filter(thread=>showResolved || !thread.resolved) as thread (thread.id)}
  <article>
    <button onclick={()=>app.selectCell(thread.anchor.r1,thread.anchor.c1)}>{rangeText(thread.anchor)}</button>
    {#each [thread,...thread.replies] as message (message.id)}
      <p><strong>{message.author===actor?'You':message.author}</strong> <time datetime={message.createdAt}>{new Date(message.createdAt).toLocaleString()}</time></p>
      <p class="message">{message.text}</p>
    {/each}
    {#if app.access!=='viewer'}
      {#if !thread.resolved}
        <form onsubmit={event=>{event.preventDefault();void submit({action:'reply',thread:thread.id,text:replies[thread.id]});}}>
          <input aria-label={'Reply to '+rangeText(thread.anchor)} maxlength="2048" required bind:value={replies[thread.id]}>
          <button disabled={busy}>Reply</button>
        </form>
      {/if}
      {#if app.access!=='commenter' || thread.author===actor}
        <button disabled={busy} onclick={()=>submit({action:'resolve',thread:thread.id,resolved:!thread.resolved})}>{thread.resolved?'Reopen':'Resolve'}</button>
      {/if}
    {/if}
  </article>
{/each}
{#each app.sheet.meta.comments as legacy (legacy.id)}
  <article>
    <button onclick={()=>app.selectCell(legacy.row,legacy.col)}>{cellName(legacy.row,legacy.col)}</button>
    <p>Workbook comment</p>
    {#each legacy.messages as message (message.id)}<p class="message"><strong>{message.author}</strong> {message.text}</p>{/each}
  </article>
{/each}

<style>
  form,.controls,article {margin-block:.6rem;}
  article {border:1px solid var(--color-border);padding:.5rem;border-radius:.35rem;}
  textarea {display:block;width:100%;}
  .controls {display:flex;justify-content:space-between;align-items:center;gap:.3rem;}
  .message {white-space:pre-wrap;overflow-wrap:anywhere;}
  strong {overflow-wrap:anywhere;}
  time {font-size:.8rem;color:var(--muted);}
</style>
