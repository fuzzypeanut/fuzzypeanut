<script lang="ts">
  import { ed } from '../editor/store.svelte';
  import RecipientPicker, {type ShareRecipient} from '../../../design-system/src/RecipientPicker.svelte';
  import type { Grant, HostedPresentations, Review, Role } from './services';

  let { service, id, role, panel, onrestore }:
    {service: HostedPresentations; id: string; role: Role; panel: 'sharing' | 'comments' | 'history';
      onrestore: (revision: number) => Promise<void>} = $props();
  let grants = $state<Grant[]>([]);
  let items = $state<Review[]>([]);
  let revisions = $state<{id: string; label: string; created: string}[]>([]);
  let recipient = $state<ShareRecipient>();
  let pickerKey = $state(0);
  let access = $state<Grant['role']>('viewer');
  let text = $state('');
  let anchor = $state('slide');
  let reply = $state<string | null>(null);
  let error = $state('');
  let busy = $state(false);
  let pendingRestore = $state<number | null>(null);

  $effect(() => {
    const slide = ed.currentSlideId;
    const selected = panel;
    let active = true;
    let updating = false;
    if (selected === 'comments') { items = []; reply = null; }
    const load = async () => {
      if (updating) return;
      updating = true;
      try {
        if (selected === 'sharing') {
          const next = await service.grants(id);
          if (active) grants = next.entries;
        } else if (selected === 'history') {
          const next = await service.list(id);
          if (active) revisions = next;
        } else {
          const next = await service.comments(id, slide);
          if (active) items = next.items;
        }
      } catch (failure) { if (active) error = (failure as Error).message; }
      finally { updating = false; }
    };
    void load();
    const timer = selected === 'sharing' ? undefined : setInterval(load, 2000);
    return () => {active = false; clearInterval(timer);};
  });

  async function task(work: () => Promise<void>) {
    busy = true;
    error = '';
    try { await work(); }
    catch (failure) { error = (failure as Error).message; }
    finally { busy = false; }
  }

  async function submitComment(event: SubmitEvent) {
    event.preventDefault();
    const slide = ed.currentSlideId;
    await task(async () => {
      await service.comment(id, {id: crypto.randomUUID(), body: text, ...(reply ? {parent: reply} :
        {slideId: slide, ...(anchor === 'object' && ed.selection.length === 1 ? {objectId: ed.selection[0]} : {})})});
      text = '';
      reply = null;
      if (ed.currentSlideId === slide) items = (await service.comments(id, slide)).items;
    });
  }
</script>

<section aria-label={panel === 'history' ? 'Revision history' : panel} class="review">
  {#if error}<p role="alert">{error}</p>{/if}
  {#if panel === 'sharing'}
    <form onsubmit={event => {
      event.preventDefault();
      const target = recipient;
      if (!target) return;
      void task(async () => {
        await service.share(id, target.kind === 'account' ? {recipient:target.id, role:access} : {groupId:target.id, role:access});
        grants = (await service.grants(id)).entries;
        recipient = undefined;
        pickerKey += 1;
      });
    }}>
      {#key pickerKey}
        <RecipientPicker disabled={busy} search={(query,cursor,signal) => service.recipients(id,query,cursor,signal)}
          onselect={value => recipient = value} />
      {/key}
      <label>Permission <select class="fp-input" bind:value={access}><option value="viewer">Viewer</option><option value="commenter">Commenter</option><option value="editor">Editor</option></select></label>
      <button class="fp-button" data-variant="primary" disabled={busy || !recipient}>Grant access</button>
    </form>
    <ul>
      {#each grants as grant ('recipient' in grant ? grant.recipient : grant.groupId)}
        {@const label=[grant.displayName ?? ('groupId' in grant ? 'Unavailable group' : 'Unavailable person'),grant.disambiguator].filter(Boolean).join(' · ')}
        <li><span>{label} ({grant.role})</span>
          <button class="fp-button" disabled={busy} onclick={() => task(async () => {
            await service.share(id, 'recipient' in grant ? {recipient:grant.recipient,role:'revoked'} : {groupId:grant.groupId,role:'revoked'});
            grants = (await service.grants(id)).entries;
          })}>Remove access</button></li>
      {/each}
    </ul>
  {:else if panel === 'comments'}
    {#if !items.length}<p>No comments on this slide.</p>{/if}
    {#each items.filter(item => !item.parent) as thread (thread.id)}
      <article>
        <strong>{thread.objectId ? 'Object comment' : 'Slide comment'}{thread.resolved ? ' · Resolved' : ''}</strong>
        <p>{thread.body}</p>
        {#each items.filter(item => item.parent === thread.id) as message (message.id)}
          <blockquote>{message.body}</blockquote>
        {/each}
        {#if role !== 'viewer'}
          <button onclick={() => reply = thread.id}>Reply</button>
          <button disabled={busy} onclick={() => task(async () => {
            const slide = ed.currentSlideId;
            await service.comment(id, {id: thread.id, resolved: !thread.resolved});
            if (ed.currentSlideId === slide) items = (await service.comments(id, slide)).items;
          })}>{thread.resolved ? 'Reopen' : 'Resolve'}</button>
        {/if}
      </article>
    {/each}
    {#if role !== 'viewer'}
      <form onsubmit={submitComment}>
        {#if reply}<button type="button" onclick={() => reply = null}>Cancel reply</button>
        {:else}<label>Anchor <select bind:value={anchor}><option value="slide">Current slide</option>
          {#if ed.selection.length === 1}<option value="object">Selected object</option>{/if}</select></label>{/if}
        <label>{reply ? 'Reply' : 'Comment'} <textarea bind:value={text} required maxlength="2000"></textarea></label>
        <button disabled={busy}>{reply ? 'Post reply' : 'Post comment'}</button>
      </form>
    {/if}
  {:else}
    {#if pendingRestore !== null}
      <p>Restore revision {pendingRestore}? This creates a new revision.</p>
      <button disabled={busy} onclick={() => task(async () => {
        if (pendingRestore === null) return;
        await onrestore(pendingRestore);
        pendingRestore = null;
        revisions = await service.list(id);
      })}>Confirm restore</button>
      <button onclick={() => pendingRestore = null}>Cancel</button>
    {/if}
    <ul>{#each revisions as revision (revision.id)}
      <li><span>{revision.label} · {new Date(revision.created).toLocaleString()}</span>
        {#if role === 'owner' || role === 'editor'}
          <button disabled={busy} onclick={() => pendingRestore = Number(revision.id)}>Restore revision {revision.id}</button>
        {/if}</li>
    {/each}</ul>
  {/if}
</section>

<style>
  .review {max-block-size: 15rem; overflow:auto; padding: .5rem 1rem; border-block-end: 1px solid var(--c-border); min-inline-size:0;}
  form {display:flex; align-items:end; flex-wrap:wrap; gap:.5rem;}
  label {display:grid; gap:.25rem;}
  select, textarea, button {color:inherit; background:var(--c-bg); border:1px solid var(--c-border); border-radius:4px; padding:.3rem .5rem;}
  textarea {min-inline-size:min(18rem, 60vw);}
  ul {list-style:none; padding:0;}
  li {display:flex; align-items:center; gap:.5rem; padding:.25rem 0; overflow-wrap:anywhere;}
  article {margin-block:.5rem; overflow-wrap:anywhere;}
</style>
