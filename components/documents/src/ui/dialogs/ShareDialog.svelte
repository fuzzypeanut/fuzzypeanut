<script lang="ts">
  import Modal from '../controls/Modal.svelte';
  import type { AppState } from '../../state/app.svelte';
  import type { SharingSettings, ShareEntry, GeneralAccess } from '../../integration/types';
  import { Lock, Globe, Users, Link2, X } from '../icons';

  let { app, onclose }: { app: AppState; onclose: () => void } = $props();
  let settings: SharingSettings | null = $state(null);
  let email = $state('');
  let role: ShareEntry['role'] = $state('editor');
  let dirty = $state(false);
  const canManage = $derived(app.role === 'owner' || app.role === 'editor');
  const emailOk = $derived(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()));

  $effect(() => {
    void app.services.sharing!.get(app.docId).then((s) => (settings = structuredClone(s)));
  });

  function add() {
    if (!settings || !emailOk) return;
    const e = email.trim();
    if (settings.entries.some((x) => x.email.toLowerCase() === e.toLowerCase())) {
      app.toast(`${e} already has access.`);
      return;
    }
    settings.entries = [...settings.entries, { email: e, role }];
    email = '';
    dirty = true;
  }

  async function save() {
    if (settings && dirty) {
      await app.services.sharing!.update(app.docId, $state.snapshot(settings) as SharingSettings);
      app.toast('Sharing settings saved.');
    }
    onclose();
  }

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(app.services.sharing!.linkFor(app.docId));
      app.toast('Link copied.');
    } catch {
      app.toast('Could not copy the link.', 'error');
    }
  }
  const accessIcon = { restricted: Lock, organization: Users, anyone: Globe } as const;
</script>

<Modal title="Share “{app.title}”" {onclose} width={540}>
  {#if settings}
    {#if canManage}
      <div class="add">
        <input class="fp-editor-input" type="email" placeholder="Add people by email" aria-label="Email address" bind:value={email} onkeydown={(e) => e.key === 'Enter' && add()} />
        <select class="fp-select role" bind:value={role} aria-label="Role for new person">
          <option value="viewer">Viewer</option>
          <option value="commenter">Commenter</option>
          <option value="editor">Editor</option>
        </select>
        <button type="button" class="fp-btn" disabled={!emailOk} onclick={add}>Add</button>
      </div>
    {/if}
    <section>
      <h3>People with access</h3>
      <ul class="people">
        <li>
          <span class="av" style:background={settings.owner.color ?? 'var(--fp-accent)'}>{settings.owner.name[0]}</span>
          <span class="who"><strong>{settings.owner.name}{settings.owner.id === app.services.user.id ? ' (you)' : ''}</strong><small>{settings.owner.email ?? ''}</small></span>
          <span class="fixed">Owner</span>
        </li>
        {#each settings.entries as entry, i (entry.email)}
          <li>
            <span class="av">{entry.email[0].toUpperCase()}</span>
            <span class="who"><strong>{entry.name ?? entry.email}</strong><small>{entry.email}</small></span>
            <select
              class="fp-select role"
              aria-label="Role for {entry.email}"
              value={entry.role}
              disabled={!canManage}
              onchange={(e) => {
                settings!.entries[i].role = (e.currentTarget as HTMLSelectElement).value as ShareEntry['role'];
                dirty = true;
              }}
            >
              <option value="viewer">Viewer</option>
              <option value="commenter">Commenter</option>
              <option value="editor">Editor</option>
            </select>
            {#if canManage}
              <button
                type="button"
                class="fp-icon-btn"
                aria-label="Remove {entry.email}"
                title="Remove access"
                onclick={() => {
                  settings!.entries = settings!.entries.filter((_, j) => j !== i);
                  dirty = true;
                }}><X size={16} /></button
              >
            {/if}
          </li>
        {/each}
      </ul>
    </section>
    <section>
      <h3>General access</h3>
      <div class="general">
        {#key settings.generalAccess}
          {@const Icon = accessIcon[settings.generalAccess]}
          <span class="gicon"><Icon size={18} /></span>
        {/key}
        <select
          class="fp-select"
          aria-label="General access"
          value={settings.generalAccess}
          disabled={!canManage}
          onchange={(e) => {
            settings!.generalAccess = (e.currentTarget as HTMLSelectElement).value as GeneralAccess;
            dirty = true;
          }}
        >
          <option value="restricted">Restricted — only people added above</option>
          <option value="organization">Anyone in your organization with the link</option>
          <option value="anyone">Anyone with the link</option>
        </select>
        {#if settings.generalAccess !== 'restricted'}
          <select
            class="fp-select role"
            aria-label="Link role"
            value={settings.linkRole}
            disabled={!canManage}
            onchange={(e) => {
              settings!.linkRole = (e.currentTarget as HTMLSelectElement).value as ShareEntry['role'];
              dirty = true;
            }}
          >
            <option value="viewer">Viewer</option>
            <option value="commenter">Commenter</option>
            <option value="editor">Editor</option>
          </select>
        {/if}
      </div>
    </section>
    <p class="note">Access rules are recorded by the sharing service; your FuzzyPeanut server enforces them when people open the link.</p>
  {:else}
    <p>Loading…</p>
  {/if}
  {#snippet actions()}
    <button type="button" class="fp-btn" onclick={copyLink}><Link2 size={16} /> Copy link</button>
    <span style="flex:1"></span>
    <button type="button" class="fp-btn fp-btn-primary" onclick={save}>Done</button>
  {/snippet}
</Modal>

<style>
  .add {
    display: flex;
    gap: 8px;
  }
  .role {
    width: auto;
    min-width: 120px;
  }
  h3 {
    margin: 0 0 8px;
    font-size: var(--fp-text-md);
    font-weight: 600;
  }
  .people {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 8px;
    max-height: 240px;
    overflow: auto;
  }
  .people li {
    display: flex;
    align-items: center;
    gap: 12px;
  }
  .av {
    width: 32px;
    height: 32px;
    border-radius: 50%;
    flex: none;
    display: grid;
    place-items: center;
    color: #fff;
    background: #7b8794;
    font-weight: 700;
  }
  .who {
    flex: 1;
    display: grid;
    min-width: 0;
  }
  .who small {
    color: var(--fp-text-muted);
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .fixed {
    color: var(--fp-text-muted);
    font-size: var(--fp-text-sm);
  }
  .general {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .gicon {
    width: 36px;
    height: 36px;
    border-radius: 50%;
    background: var(--fp-surface-2);
    display: grid;
    place-items: center;
    flex: none;
  }
  .note {
    margin: 0;
    font-size: var(--fp-text-sm);
    color: var(--fp-text-muted);
  }
</style>
