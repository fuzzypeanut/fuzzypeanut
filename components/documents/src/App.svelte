<script lang="ts">
  import { onMount } from 'svelte';
  import TitleBar from './ui/TitleBar.svelte';
  import Toolbar from './ui/Toolbar.svelte';
  import Canvas from './ui/Canvas.svelte';
  import OutlinePanel from './ui/panels/OutlinePanel.svelte';
  import SidePanel from './ui/panels/SidePanel.svelte';
  import FindBar from './ui/panels/FindBar.svelte';
  import MenuList from './ui/controls/MenuList.svelte';
  import LinkDialog from './ui/dialogs/LinkDialog.svelte';
  import PageSetupDialog from './ui/dialogs/PageSetupDialog.svelte';
  import OpenDialog from './ui/dialogs/OpenDialog.svelte';
  import ShareDialog from './ui/dialogs/ShareDialog.svelte';
  import NativeShare from './integration/native/Share.svelte';
  import SimpleDialogs from './ui/dialogs/SimpleDialogs.svelte';
  import CommandDialogs from './ui/dialogs/CommandDialogs.svelte';
  import { X, Printer } from './ui/icons';
  import { AppState } from './state/app.svelte';
  import { globalKeyHandler } from './commands/registry';
  import { contextMenuItems } from './commands/menus';
  import { paragraphStyleRules } from './model/styles';
  import type { DocumentServices } from './integration/types';

  let { services }: { services: DocumentServices } = $props();
  // svelte-ignore state_referenced_locally
  const app = new AppState(services);
  // Exposed for automated browser tests and host-page integration.
  // svelte-ignore state_referenced_locally
  if (!services.native) (window as unknown as { fpDocs: AppState }).fpDocs = app;

  let systemDark = $state(typeof matchMedia !== 'undefined' && matchMedia('(prefers-color-scheme: dark)').matches);
  const theme = $derived(app.theme === 'system' ? (systemDark ? 'dark' : 'light') : app.theme);
  $effect(() => {
    if (!services.native) document.documentElement.dataset.theme = theme;
  });

  let workspace: HTMLElement;
  const importAccept = $derived(
    services.formats
      .filter((f) => f.import)
      .flatMap((f) => [`.${f.extension}`, f.mimeType, ...(f.accept ?? [])])
      .join(','),
  );

  onMount(() => {
    const mq = matchMedia('(prefers-color-scheme: dark)');
    const onScheme = () => (systemDark = mq.matches);
    mq.addEventListener('change', onScheme);
    const keys = globalKeyHandler(app);
    const onKey = (e: KeyboardEvent) => {
      if (services.native && !e.composedPath().includes(workspace)) return;
      if (e.key === 'Escape' && app.printPreview && !app.dialog) {
        app.printPreview = false;
        return;
      }
      keys(e);
    };
    window.addEventListener('keydown', onKey);
    const before = () => app.beginPrint();
    const after = () => app.endPrint();
    window.addEventListener('beforeprint', before);
    window.addEventListener('afterprint', after);
    const onHide = () => {
      if (document.visibilityState === 'hidden') void app.flushSave();
    };
    document.addEventListener('visibilitychange', onHide);
    const onUnload = (e: BeforeUnloadEvent) => {
      if (app.saveStatus === 'unsaved' || app.saveStatus === 'saving' || app.saveStatus === 'error') {
        void app.flushSave();
        e.preventDefault();
      }
    };
    window.addEventListener('beforeunload', onUnload);
    const onHash = () => {
      const id = new URLSearchParams(location.hash.slice(1)).get('doc');
      if (id && id !== app.docId) void app.openDocument(id);
    };
    window.addEventListener('hashchange', onHash);
    return () => {
      mq.removeEventListener('change', onScheme);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('beforeprint', before);
      window.removeEventListener('afterprint', after);
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('beforeunload', onUnload);
      window.removeEventListener('hashchange', onHash);
    };
  });

  const closeDialog = () => (app.dialog = null);
</script>

<svelte:head>
  {@html `<style>${paragraphStyleRules('.fp-editor')}</style>`}
</svelte:head>

<div class="fp-app" bind:this={workspace} data-theme={theme} class:is-preview={app.printPreview}>
  {#if app.printPreview}
    <div class="fp-preview-bar">
      <strong>Print preview</strong>
      <span>{app.layout.pageCount} page{app.layout.pageCount === 1 ? '' : 's'} · {app.title}</span>
      <span class="grow"></span>
      <label class="zoom"
        >Zoom
        <select class="fp-select" value={String(app.zoom)} onchange={(e) => app.setZoom((e.currentTarget as HTMLSelectElement).value === 'fit' ? 'fit' : Number((e.currentTarget as HTMLSelectElement).value))}>
          <option value="fit">Fit</option>
          {#each [0.5, 0.75, 1, 1.25, 1.5] as z (z)}<option value={String(z)}>{z * 100}%</option>{/each}
        </select>
      </label>
      <button type="button" class="fp-btn fp-btn-primary" onclick={() => app.print()}><Printer size={16} /> Print</button>
      <button type="button" class="fp-icon-btn fp-icon-btn-round" aria-label="Close print preview" title="Close (Esc)" onclick={() => (app.printPreview = false)}><X size={20} /></button>
    </div>
  {:else}
    <div class="fp-chrome">
      {#if !app.compact}<TitleBar {app} />{/if}
      <Toolbar {app} />
    </div>
  {/if}

  <div class="fp-body">
    {#if app.showOutline && !app.printPreview}<OutlinePanel {app} />{/if}
    <div class="fp-center">
      <Canvas {app} />
      {#if app.findOpen && !app.printPreview}<FindBar {app} />{/if}
    </div>
    {#if app.rightPanel && !app.printPreview}<SidePanel {app} />{/if}
  </div>

  {#if app.loading}
    <div class="fp-loading" role="status">Loading document…</div>
  {/if}
</div>

{#if app.contextMenu}
  <MenuList items={contextMenuItems(app)} {app} x={app.contextMenu.x} y={app.contextMenu.y} label="Context menu" onclose={() => (app.contextMenu = null)} />
{/if}

{#if app.dialog}
  {#key app.dialog}
    {#if app.dialog.kind === 'link' && app.ed}
      <LinkDialog {app} onclose={closeDialog} />
    {:else if app.dialog.kind === 'pageSetup' && app.ed}
      <PageSetupDialog {app} onclose={closeDialog} />
    {:else if app.dialog.kind === 'open'}
      <OpenDialog {app} onclose={closeDialog} />
    {:else if app.dialog.kind === 'share'}
      {#if services.nativeSharing}<NativeShare {app} onclose={closeDialog} />{:else}<ShareDialog {app} onclose={closeDialog} />{/if}
    {:else if app.dialog.kind === 'shortcuts' || app.dialog.kind === 'palette'}
      <CommandDialogs {app} dialog={app.dialog} onclose={closeDialog} />
    {:else}
      <SimpleDialogs {app} dialog={app.dialog} onclose={closeDialog} />
    {/if}
  {/key}
{/if}

<div class="fp-toasts" aria-live="polite">
  {#each app.toasts as t (t.id)}
    <div class="fp-toast" class:is-error={t.kind === 'error'} role={t.kind === 'error' ? 'alert' : 'status'}>
      <span>{t.text}</span>
      {#if t.action}<button type="button" onclick={() => (t.action!.run(), app.dismissToast(t.id))}>{t.action.label}</button>{/if}
      <button type="button" aria-label="Dismiss" onclick={() => app.dismissToast(t.id)}><X size={16} /></button>
    </div>
  {/each}
</div>

<input
  id="fp-import-input"
  type="file"
  hidden
  accept={importAccept}
  onchange={(e) => {
    const input = e.currentTarget as HTMLInputElement;
    const f = input.files?.[0];
    if (f) void app.importFile(f);
    input.value = '';
  }}
/>
<input
  id="fp-image-input"
  type="file"
  hidden
  accept="image/*"
  multiple
  onchange={(e) => {
    const input = e.currentTarget as HTMLInputElement;
    const files = [...(input.files ?? [])];
    if (files.length) void app.insertImageFiles(files, null);
    input.value = '';
  }}
/>

<style>
  .fp-app {
    height: 100%;
    display: flex;
    flex-direction: column;
    background: var(--fp-bg);
  }
  .fp-chrome {
    flex: none;
  }
  .fp-body {
    flex: 1;
    min-height: 0;
    display: flex;
    position: relative;
  }
  .fp-center {
    flex: 1;
    min-width: 0;
    display: flex;
    position: relative;
  }
  .fp-preview-bar {
    display: flex;
    align-items: center;
    gap: 16px;
    height: 56px;
    padding: 0 16px 0 24px;
    background: var(--fp-surface);
    border-bottom: 1px solid var(--fp-border);
    flex-wrap: nowrap;
  }
  .fp-preview-bar span {
    color: var(--fp-text-muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .fp-preview-bar .grow {
    flex: 1;
  }
  .zoom {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: var(--fp-text-sm);
  }
  .zoom .fp-select {
    width: auto;
    height: 32px;
  }
  .fp-loading {
    position: fixed;
    inset: 0;
    display: grid;
    place-items: center;
    background: var(--fp-bg);
    color: var(--fp-text-muted);
    z-index: 800;
  }
  @media (max-width: 600px) {
    .fp-preview-bar > span:not(.grow),
    .zoom {
      display: none;
    }
  }
</style>
