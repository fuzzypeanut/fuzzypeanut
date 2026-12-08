<script lang="ts">
  import MenuBar from './MenuBar.svelte';
  import { History, MessageSquare, Lock, Globe, Sun, Moon, CircleCheck } from './icons';
  import { execute } from '../commands/registry';
  import type { AppState } from '../state/app.svelte';

  let { app }: { app: AppState } = $props();
  let draft = $state('');
  let editing = $state(false);
  const value = $derived(editing ? draft : app.title);
  const openComments = $derived(app.comments.filter((c) => !c.resolved).length);
  const statusText = $derived(
    { saved: app.services.native ? 'Saved' : 'Saved to this device', saving: 'Saving…', unsaved: 'Unsaved changes', error: 'Couldn’t save', offline: 'Offline' }[app.saveStatus],
  );
  let shared = $state(false);
  $effect(() => {
    const id = app.docId;
    void app.dialog;
    if (id) void app.services.sharing?.get(id).then((s) => (shared = s.generalAccess !== 'restricted' || s.entries.length > 0));
  });
  const darkNow = $derived(app.theme === 'dark' || (app.theme === 'system' && typeof matchMedia !== 'undefined' && matchMedia('(prefers-color-scheme: dark)').matches));

  function commit() {
    if (!editing) return;
    editing = false;
    app.rename(draft);
  }
</script>

<header class="tb">
  {#if app.services.libraryLocation}
    <button type="button" class="fp-btn" onclick={() => app.returnToLibrary()} aria-label="Return to Documents">‹ <span class="return-label">Documents</span></button>
  {/if}
  <div class="logo" aria-hidden="true">
    <svg viewBox="0 0 32 40" width="26" height="34"
      ><path d="M4 0h17l11 11v25a4 4 0 0 1-4 4H4a4 4 0 0 1-4-4V4a4 4 0 0 1 4-4z" fill="var(--fp-accent)" /><path
        d="M21 0v8a3 3 0 0 0 3 3h8z"
        fill="#fff"
        opacity=".55"
      /><rect x="7" y="18" width="18" height="2.6" rx="1.3" fill="#fff" /><rect x="7" y="24" width="18" height="2.6" rx="1.3" fill="#fff" /><rect
        x="7"
        y="30"
        width="12"
        height="2.6"
        rx="1.3"
        fill="#fff"
      /></svg
    >
  </div>
  <div class="main">
    <div class="row1">
      <input
        id="fp-title-input"
        class="title"
        aria-label="Document title"
        {value}
        size={Math.max(8, Math.min(60, value.length + 1))}
        readonly={app.readOnly}
        onfocus={() => {
          draft = app.title;
          editing = true;
        }}
        oninput={(e) => (draft = (e.target as HTMLInputElement).value)}
        onblur={commit}
        onkeydown={(e) => {
          if (e.key === 'Enter') {
            commit();
            app.editor?.focus();
          } else if (e.key === 'Escape') {
            editing = false;
            app.editor?.focus();
          }
        }}
      />
      <span class="status" class:is-error={app.saveStatus === 'error'} role="status" aria-live="polite" title={app.lastSavedAt ? `Last saved ${new Date(app.lastSavedAt).toLocaleString()}` : ''}>
        {#if app.saveStatus === 'saved'}<CircleCheck size={14} />{/if}
        {statusText}
      </span>
      {#if app.recoveredDraft}
        <button type="button" class="fp-btn fp-btn-sm" onclick={() => app.offerDraftRecovery()}>Recover local draft</button>
      {/if}
      {#if app.externalChange}
        <button type="button" class="fp-btn fp-btn-sm" onclick={() => app.reloadFromStorage()}>Changed in another tab · Reload</button>
      {/if}
    </div>
    <MenuBar {app} />
  </div>
  <div class="actions">
    {#if app.canSeeHistory}
    <button
      type="button"
      class="fp-icon-btn fp-icon-btn-round"
      class:is-active={app.rightPanel === 'history'}
      title="Version history"
      aria-label="Version history"
      onclick={() => execute(app, 'file.history')}><History size={20} /></button
    >
    {/if}
    {#if app.services.comments}
    <button
      type="button"
      class="fp-icon-btn fp-icon-btn-round cm"
      class:is-active={app.rightPanel === 'comments'}
      title="All comments"
      aria-label="All comments ({openComments} open)"
      onclick={() => execute(app, 'view.comments')}
      ><MessageSquare size={20} />{#if openComments}<span class="badge">{openComments}</span>{/if}</button
    >
    {/if}
    <button
      type="button"
      class="fp-icon-btn fp-icon-btn-round"
      title={darkNow ? 'Switch to light theme' : 'Switch to dark theme'}
      aria-label={darkNow ? 'Switch to light theme' : 'Switch to dark theme'}
      onclick={() => {
        app.theme = darkNow ? 'light' : 'dark';
        app.savePrefs();
      }}>{#if darkNow}<Sun size={20} />{:else}<Moon size={20} />{/if}</button
    >
    {#if app.services.sharing || app.services.nativeSharing}
    <button type="button" class="fp-btn fp-btn-primary share" aria-label="Share" disabled={app.loading || !app.docId} onclick={() => app.services.nativeSharing ? app.dialog = { kind:'share' } : execute(app, 'share')}>
      {#if shared}<Globe size={16} />{:else}<Lock size={16} />{/if}
      <span>Share</span>
    </button>
    {/if}
    <span class="avatar" title="Signed in as {app.services.user.name}" style:background={app.services.user.color ?? 'var(--fp-accent)'}
      >{app.services.user.name.slice(0, 1).toUpperCase()}</span
    >
  </div>
</header>

<style>
  @media(max-width: 45rem) { .return-label { display:none; } }
  .tb {
    display: flex;
    align-items: center;
    gap: var(--fp-space-3);
    height: var(--fp-titlebar-h);
    padding: 0 var(--fp-space-5) 0 var(--fp-space-4);
    background: var(--fp-bg);
  }
  .logo {
    flex: none;
    width: 40px;
    display: grid;
    place-items: center;
  }
  .main {
    flex: 1;
    min-width: 0;
    display: grid;
    gap: 0;
  }
  .row1 {
    display: flex;
    align-items: center;
    gap: var(--fp-space-3);
    min-width: 0;
  }
  .title {
    font-size: var(--fp-text-xl);
    border: 1px solid transparent;
    border-radius: var(--fp-radius-sm);
    padding: 1px 6px;
    margin-left: -7px;
    background: transparent;
    min-width: 0;
    max-width: 100%;
    text-overflow: ellipsis;
  }
  .title:hover {
    border-color: var(--fp-border-strong);
  }
  .title:focus {
    outline: 2px solid var(--fp-accent);
    border-color: transparent;
  }
  .status {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: var(--fp-text-sm);
    color: var(--fp-text-muted);
    white-space: nowrap;
  }
  .status.is-error {
    color: var(--fp-danger);
  }
  .actions {
    display: flex;
    align-items: center;
    gap: var(--fp-space-2);
    flex: none;
  }
  .cm {
    position: relative;
  }
  .badge {
    position: absolute;
    top: 2px;
    right: 1px;
    min-width: 16px;
    height: 16px;
    padding: 0 4px;
    border-radius: 8px;
    background: var(--fp-accent);
    color: var(--fp-on-accent);
    font-size: 10px;
    line-height: 16px;
    font-weight: 700;
  }
  .share {
    padding: 0 var(--fp-space-5);
    height: 40px;
  }
  .avatar {
    width: 32px;
    height: 32px;
    border-radius: 50%;
    display: grid;
    place-items: center;
    color: #fff;
    font-weight: 700;
    margin-left: var(--fp-space-2);
  }
  @media (max-width: 720px) {
    .status {
      display: none;
    }
    .share span {
      display: none;
    }
    .share {
      padding: 0 12px;
    }
    .avatar {
      display: none;
    }
  }
  @media (max-width: 480px) {
    .actions .fp-icon-btn-round:not(.cm) {
      display: none;
    }
    .tb {
      padding: 0 8px;
      gap: 4px;
    }
    .logo {
      width: 28px;
    }
  }
</style>
