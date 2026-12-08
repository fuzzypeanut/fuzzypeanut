<script lang="ts">
  import { onMount } from 'svelte';
  import { App } from './state.svelte';
  import Header from './Header.svelte';
  import Toolbar from './Toolbar.svelte';
  import FormulaBar from './FormulaBar.svelte';
  import Grid from './Grid.svelte';
  import BottomBar from './BottomBar.svelte';
  import SidePanel from './SidePanel.svelte';
  import Menu from './Menu.svelte';
  import Dialogs from './Dialogs.svelte';
  import Popups from './Popups.svelte';
  import { localServices } from '../services/local';
  import type { Services } from '../services/types';

  let { services = localServices(), initialId }: { services?: Services; initialId?: string } = $props();
  const app = new App(services);
  let ready = $state(false);

  $effect(() => {
    if (!services.native) document.documentElement.dataset.theme = app.theme;
  });

  $effect(() => { if (ready) app.publishSelection(app.sheetId,$state.snapshot(app.primary)); });

  onMount(() => {
    if (!services.native) (window as unknown as { __fpSheets: App }).__fpSheets = app; // for automated browser tests
    const m = /#doc=([\w-]+)/.exec(location.hash);
    const params = new URLSearchParams(location.search);
    const example = params.get('example');
    (async () => {
      try {
        if (initialId) await app.openDocument(initialId);
        else if (example) await app.openExample(example);
        else if (m) await app.openDocument(m[1]);
        else {
          const docs = await app.services.persistence.list();
          if (docs.length) await app.openDocument(docs[0].id);
          else await app.newDocument();
        }
      } catch (e) {
        console.error(e);
        app.notify('Storage is unavailable; changes will not be saved.', 'error');
      }
      ready = true;
    })();
    const beforeUnload = (e: BeforeUnloadEvent) => {
      if (app.saving !== 'saved') {
        app.flushSave();
        e.preventDefault();
      }
    };
    const hash = () => {
      const mm = /#doc=([\w-]+)/.exec(location.hash);
      if (mm && mm[1] !== app.docId) app.flushSave().then(() => app.openDocument(mm[1]));
    };
    window.addEventListener('beforeunload', beforeUnload);
    if (!services.native) window.addEventListener('hashchange', hash);
    return () => {
      window.removeEventListener('beforeunload', beforeUnload);
      window.removeEventListener('hashchange', hash);
      app.dispose();
    };
  });
</script>

{#if services.native && !ready}
  <p role="status">Loading workbook…</p>
{:else if services.native && !app.docId}
  <p role="alert">Could not open this workbook.</p><button onclick={()=>services.returnToLibrary?.()}>Return to Spreadsheets</button>
{:else}
<div class="app" data-ready={ready}>
  <Header {app} />
  {#if app.draftNotice}<p role="status">{app.draftNotice}</p>{/if}
  {#if app.recoveredDraft && !app.readOnly}
    <div role="status">Unsaved workbook draft found.
      <button onclick={()=>app.recoverDraft()}>Restore draft</button>
      <button onclick={()=>app.downloadDraft()}>Download draft</button>
      <button onclick={()=>app.discardDraft()}>Discard draft</button>
    </div>
  {/if}
  <Toolbar {app} />
  {#if app.showFormulaBar}<FormulaBar {app} />{/if}
  <div class="work">
    <Grid {app} />
    <SidePanel {app} />
  </div>
  <BottomBar {app} />
</div>

{/if}

{#if app.menu}
  <Menu items={app.menu.items} x={app.menu.x} y={app.menu.y} onclose={() => { app.menu = null; app.focusGrid(); }} />
  <div class="menu-scrim" role="presentation" onpointerdown={() => (app.menu = null)}></div>
{/if}
<Popups {app} />
<Dialogs {app} />
{#if app.toast}
  <div class="toast" class:error={app.toast.kind === 'error'} role="status" data-testid="toast">{app.toast.text}</div>
{/if}

<style>
  .app {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-width: 0;
  }
  .work {
    flex: 1;
    min-height: 0;
    display: flex;
  }
  .menu-scrim {
    position: fixed;
    inset: 0;
    z-index: 999;
  }
  .toast {
    position: fixed;
    left: 50%;
    bottom: 56px;
    transform: translateX(-50%);
    z-index: 1100;
    max-width: min(560px, calc(100vw - 24px));
    padding: var(--space-4) var(--space-6);
    border-radius: var(--radius-sm);
    background: #323232;
    color: #fff;
    box-shadow: var(--shadow-2);
    font-size: var(--text-md);
  }
  .toast.error {
    background: #8c1d18;
  }
</style>
