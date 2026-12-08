<script lang="ts">
  import { onMount } from 'svelte';
  import Dialog from '../../../../design-system/src/Dialog.svelte';
  import Button from '../../../../design-system/src/Button.svelte';
  import type { AppState } from '../../state/app.svelte';
  import type { Role } from '../types';
  import RecipientPicker, {type ShareRecipient} from '../../../../design-system/src/RecipientPicker.svelte';

  type Subject = {recipient:string;groupId?:never} | {groupId:string;recipient?:never};
  type Grant = Subject & {role:Exclude<Role,'owner'>;displayName?:string;disambiguator?:string};
  let { app, onclose }: {app:AppState; onclose:()=>void} = $props();
  let entries: Grant[] = $state([]);
  let recipient = $state<ShareRecipient>();
  let pickerKey = $state(0);
  let role: Grant['role'] = $state('viewer');
  let busy = $state(false);
  let error = $state('');
  let copied = $state(false);
  let open = $state(true);
  $effect(() => { if (!open) onclose(); });
  const canShare = $derived(app.role === 'owner');

  async function load() {
    if (!canShare) return;
    try { entries = await app.services.nativeSharing!.list(app.docId); }
    catch { error = 'Sharing settings could not be loaded.'; }
  }
  onMount(load);
  async function change(subject:Subject, next: Grant['role'] | null) {
    busy = true;
    error = '';
    try {
      await app.services.nativeSharing! .change(app.docId,subject,next);
      if (recipient?.id === (subject.recipient ?? subject.groupId)) { recipient = undefined; pickerKey += 1; }
      await load();
    } catch { error = 'Access could not be changed. The recipient may no longer be eligible. Search again to verify access.'; }
    finally { busy = false; }
  }
  async function copyLink() {
    try { await navigator.clipboard.writeText(location.origin + location.pathname); copied = true; }
    catch { error = 'Could not copy the link. You can copy it from the browser address bar.'; }
  }
</script>

<Dialog bind:open title={'Share “'+app.title+'”'} footer={actions}>
  <p>Only people with access in this organization can open this document. You can send the link to someone after granting access.</p>
  {#if canShare}
    <form onsubmit={event => {
      event.preventDefault();
      if (recipient) void change(recipient.kind === 'account' ? {recipient:recipient.id} : {groupId:recipient.id}, role);
    }}>
      {#key pickerKey}
        <RecipientPicker search={(query,cursor,signal) => app.services.nativeSharing!.search(app.docId,query,cursor,signal)}
          onselect={value => recipient = value} disabled={busy} />
      {/key}
      <label>Permission<select bind:value={role}><option value="viewer">Viewer</option><option value="commenter">Commenter</option><option value="editor">Editor</option></select></label>
      <Button type="submit" primary disabled={busy || !recipient}>Grant access</Button>
    </form>
    {#if entries.length}
      <h3>People and groups with access</h3>
      <ul>
        {#each entries as entry ((entry.recipient ? 'account:' : 'group:') + (entry.recipient ?? entry.groupId))}
          {@const label = [entry.displayName ?? (entry.groupId ? 'Unavailable group' : 'Unavailable person'), entry.disambiguator].filter(Boolean).join(' · ')}
          {@const subject = entry.recipient !== undefined ? {recipient:entry.recipient} : {groupId:entry.groupId}}
          <li><span>{entry.groupId ? 'Group: ' : ''}{label}</span>
            <select aria-label={'Permission for '+label} value={entry.role} disabled={busy}
              onchange={(event) => change(subject,event.currentTarget.value as Grant['role'])}>
              <option value="viewer">Viewer</option><option value="commenter">Commenter</option><option value="editor">Editor</option>
            </select>
            <Button disabled={busy} onclick={() => change(subject,null)}>Remove access</Button>
          </li>
        {/each}
      </ul>
    {/if}
  {/if}
  {#if error}<p role="alert">{error}</p>{/if}
  {#if copied}<p role="status">Link copied.</p>{/if}
</Dialog>

{#snippet actions()}
  <Button onclick={copyLink}>Copy link</Button>
  <Button primary onclick={() => open = false}>Done</Button>
{/snippet}

<style>
  form { display:grid; gap:.5rem; }
  li { display:flex; gap:.5rem; flex-wrap:wrap; align-items:end; }
  label { display:grid; gap:.25rem; }
  ul { padding:0; list-style:none; }
  li { padding:.5rem 0; align-items:center; border-bottom:1px solid var(--divider); }
  li span { flex:1; overflow-wrap:anywhere; }
</style>
