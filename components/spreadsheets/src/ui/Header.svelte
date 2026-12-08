<script lang="ts">
  import type { App } from './state.svelte';
  import Icon from './Icon.svelte';
  import { moon, sun, history, comments, cloudDone, cloudSync, cloudAlert, eye } from './icons';
  import { buildMenus } from './menus';

  let { app }: { app: App } = $props();
  let title = $state('');
  let editingTitle = $state(false);
  let openIndex = $state<number | null>(null);

  $effect(() => {
    void app.version;
    if (!editingTitle) title = app.wb.title;
  });

  const menus = $derived(buildMenus(app));

  function openMenu(i: number, e: MouseEvent) {
    if (app.editor) app.commitEdit('none');
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    openIndex = i;
    app.menu = { x: r.left, y: r.bottom + 2, items: menus[i].items() };
  }
  function hoverMenu(i: number, e: MouseEvent) {
    if (openIndex !== null && app.menu && openIndex !== i) openMenu(i, e);
  }
  $effect(() => {
    if (!app.menu) openIndex = null;
  });

  function commitTitle() {
    editingTitle = false;
    app.rename(title);
    app.focusGrid();
  }

  const saveLabel = $derived(
    app.saving === 'saved' ? (app.services.native ? 'All changes saved' : 'All changes saved on this device') : app.saving === 'saving' ? 'Saving…' : app.saving === 'error' ? 'Could not save' : 'Unsaved changes',
  );
</script>

<header class="header">
  <div class="logo" aria-hidden="true">
    <svg viewBox="0 0 32 32" width="30" height="30">
      <rect x="1" y="1" width="30" height="30" rx="8" fill="#b7791f" />
      <rect x="7" y="8" width="18" height="16" rx="2" fill="#fff8eb" />
      <path d="M7 13.5h18M7 19h18M13 8v16M19 8v16" stroke="#b7791f" stroke-width="1.5" />
    </svg>
  </div>
  <div class="main">
    <div class="title-row">
      <input
        class="title"
        aria-label="Spreadsheet name"
        data-testid="doc-title"
        bind:value={title}
        readonly={app.readOnly}
        onfocus={() => (editingTitle = true)}
        onblur={commitTitle}
        onkeydown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            (e.currentTarget as HTMLInputElement).blur();
          }
          if (e.key === 'Escape') {
            title = app.wb.title;
            (e.currentTarget as HTMLInputElement).blur();
          }
        }}
        size={Math.max(8, title.length + 1)}
      />
      <span class="save" title={saveLabel} aria-label={saveLabel} data-testid="save-status">
        <Icon path={app.saving === 'saved' ? cloudDone : app.saving === 'error' ? cloudAlert : cloudSync} size={18} />
      </span>
      {#if app.readOnly}
        <span class="badge"><Icon path={eye} size={14} /> View only</span>
      {/if}
    </div>
    <nav class="menubar" aria-label="Menu bar">
      {#each menus as m, i}
        <button class="mb" class:open={openIndex === i} onclick={(e) => openMenu(i, e)} onmouseenter={(e) => hoverMenu(i, e)} data-testid="menu-{m.label.toLowerCase()}">{m.label}</button>
      {/each}
    </nav>
  </div>
  <div class="right">
    {#if app.services.native}
      <button class="icon library-action" onclick={()=>app.returnToLibrary()}>Return to Spreadsheets</button>
      {#if app.saving==='error'}<button class="icon library-action" onclick={()=>app.downloadRecoveryCopy()}>Download recovery copy</button>{/if}
    {/if}
    {#each app.peers.slice(0, 4) as p}
      <span class="peer" style="background:{p.user.color ?? '#9334e6'}" title="{p.user.name} is viewing">{p.user.name.slice(0, 1)}</span>
    {/each}
    <button class="icon" title="Version history" aria-label="Version history" onclick={() => (app.panel = app.panel === 'history' ? null : 'history')}><Icon path={history} size={22} /></button>
    <button class="icon" title="Comments" aria-label="Comments" onclick={() => (app.panel = app.panel === 'comments' ? null : 'comments')}><Icon path={comments} size={22} /></button>
    {#if !app.services.native}<button class="icon" title={app.theme === 'dark' ? 'Light theme' : 'Dark theme'} aria-label="Toggle theme" data-testid="theme-toggle" onclick={() => app.setTheme(app.theme === 'dark' ? 'light' : 'dark')}>
      <Icon path={app.theme === 'dark' ? sun : moon} size={22} />
    </button>{/if}
  </div>
</header>

<style>
  .header {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    padding: var(--space-3) var(--space-5) 0;
    background: var(--color-surface);
  }
  .logo {
    padding: 0 var(--space-2);
  }
  .main {
    flex: 1;
    min-width: 0;
  }
  .title-row {
    display: flex;
    align-items: center;
    gap: var(--space-3);
  }
  .title {
    font-size: var(--text-xl);
    border: 1px solid transparent;
    border-radius: var(--radius-sm);
    padding: 1px var(--space-2);
    background: transparent;
    max-width: 50vw;
  }
  .title:hover {
    border-color: var(--color-border);
  }
  .title:focus {
    outline: 2px solid var(--color-focus);
    background: var(--color-bg);
  }
  .save {
    color: var(--color-text-muted);
  }
  .badge {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: var(--text-sm);
    color: var(--color-text-muted);
    padding: 2px var(--space-3);
    border-radius: var(--radius-pill);
    background: var(--color-surface-2);
  }
  .menubar {
    display: flex;
    gap: 2px;
    margin-left: -2px;
    padding-bottom: 2px;
  }
  .mb {
    border: 0;
    background: none;
    font-size: var(--text-md);
    padding: 3px var(--space-3);
    border-radius: var(--radius-sm);
    cursor: pointer;
  }
  .mb:hover,
  .mb.open {
    background: var(--color-hover);
  }
  .right {
    display: flex;
    align-items: center;
    gap: var(--space-2);
  }
  .icon {
    display: grid;
    place-items: center;
    width: 40px;
    height: 40px;
    border: 0;
    border-radius: 50%;
    background: none;
    color: var(--color-text-muted);
    cursor: pointer;
  }
  .library-action {
    width: auto;
    padding-inline: var(--space-3);
    border-radius: var(--radius-sm);
    white-space: nowrap;
  }
  .icon:hover {
    background: var(--color-hover);
  }
  .peer {
    display: grid;
    place-items: center;
    width: 28px;
    height: 28px;
    border-radius: 50%;
    color: #fff;
    font-size: var(--text-sm);
  }
  @media (max-width: 600px) {
    .right .icon:not([data-testid='theme-toggle']) {
      display: none;
    }
    .menubar {
      overflow-x: auto;
    }
  }
</style>
