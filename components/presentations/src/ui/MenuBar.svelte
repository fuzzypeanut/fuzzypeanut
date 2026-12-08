<script lang="ts">
  import { ed } from '../editor/store.svelte';
  import { menubar } from '../editor/menus';
  import * as A from '../editor/actions';
  import * as C from '../model/commands';
  import MenuList from './MenuList.svelte';
  import Icon from './Icon.svelte';

  let { hosted = false }: { hosted?: boolean } = $props();
  let openId = $state<string | null>(null);
  let pos = $state({ x: 0, y: 0 });
  let presentMenu = $state(false);
  const menus = menubar();
  const items = $derived.by(() => {
    void ed.version;
    void ed.selection;
    void ed.ui;
    const entries = openId ? (menus.find((m) => m.id === openId)?.items() ?? []) : [];
    return hosted ? entries.filter(item => item.label !== 'App theme') : entries;
  });

  function open(id: string, el: HTMLElement) {
    const r = el.getBoundingClientRect();
    pos = { x: r.left, y: r.bottom };
    openId = id;
  }

  function rename(e: Event) {
    const v = (e.currentTarget as HTMLInputElement).value.trim() || 'Untitled presentation';
    if (v !== ed.doc.title) ed.exec('Rename', C.renamePresentation(v));
  }

  const saveText = $derived(
    ed.saveState === 'saving' ? 'Saving…' : ed.saveState === 'unsaved' ? 'Unsaved changes' : ed.saveState === 'error' ? 'Could not save' : hosted ? 'Saved' : 'Saved to this browser',
  );
</script>

<svelte:window onclick={(e) => { if (!(e.target as HTMLElement).closest('.menubar-pop, .menubar-btn, .present-split')) { openId = null; presentMenu = false; } }} />

<header class="titlebar" class:hosted>
  {#if hosted}<button class="btn" onclick={A.returnToLibrary}>Return to Presentations</button>{/if}
  <div class="logo" aria-hidden="true">
    <svg viewBox="0 0 32 32" width="34" height="34"><rect x="5" y="4" width="22" height="24" rx="3" fill="#f4b400" /><rect x="9" y="11" width="14" height="10" rx="1.5" fill="#fff" /></svg>
  </div>
  <div class="title-col">
    <div class="title-row">
      <input
        class="doc-title"
        aria-label="Presentation title"
        readonly={ed.readOnly}
        value={ed.doc.title}
        onchange={rename}
        onkeydown={(e) => { if (e.key === 'Enter') (e.currentTarget as HTMLInputElement).blur(); }}
        size={Math.max(8, Math.min(48, ed.doc.title.length + 1))}
      />
      <span class="save" class:err={ed.saveState === 'error'} data-testid="save-state">{saveText}</span>
      {#if ed.mode === 'master'}<span class="badge">Editing master</span>{/if}
    </div>
    <nav class="menus" aria-label="Main menu">
      {#each menus as m}
        <button
          class="menubar-btn"
          class:open={openId === m.id}
          data-testid="menu-{m.id}"
          onclick={(e) => (openId === m.id ? (openId = null) : open(m.id, e.currentTarget))}
          onmouseenter={(e) => { if (openId && openId !== m.id) open(m.id, e.currentTarget); }}>{m.label}</button
        >
      {/each}
    </nav>
  </div>
  <div class="right">
    {#if !hosted}<button
      class="icon-btn"
      title={ed.ui.appTheme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
      aria-label="Toggle app theme"
      data-testid="theme-toggle"
      onclick={() => { ed.ui.appTheme = ed.ui.appTheme === 'dark' ? 'light' : 'dark'; ed.savePrefs(); }}
    >
      <Icon name={ed.ui.appTheme === 'dark' ? 'sun' : 'moon'} />
    </button>{/if}
    {#if ed.mode === 'master'}
      <button class="btn" onclick={() => A.exitMaster()} data-testid="exit-master">Close master</button>
    {/if}
    <div class="present-split">
      <button class="btn primary" onclick={() => A.present('show')} data-testid="present" title="Start slideshow from this slide (Ctrl+Enter)">
        <Icon name="present" size={18} /> <span class="label">Slideshow</span>
      </button>
      <button class="btn primary caret" aria-label="More presentation options" onclick={() => (presentMenu = !presentMenu)}>
        <Icon name="chevronDown" size={16} />
      </button>
      {#if presentMenu}
        <div class="present-pop">
          <MenuList
            items={[
              { label: 'Present from beginning', action: () => A.present('show', true) },
              { label: 'Presenter view', action: () => A.present('presenter'), testId: 'presenter-view' },
            ]}
            onclose={() => (presentMenu = false)}
          />
        </div>
      {/if}
    </div>
  </div>
</header>

{#if openId}
  <div class="menubar-pop" style="left:{pos.x}px;top:{pos.y}px">
    <MenuList {items} onclose={() => (openId = null)} />
  </div>
{/if}

<style>
  .titlebar {
    display: flex;
    align-items: center;
    gap: var(--sp-3);
    padding: var(--sp-2) var(--sp-5) 0 var(--sp-3);
    background: var(--c-bg);
    min-height: 60px;
  }
  .logo {
    padding: 0 var(--sp-1);
  }
  .title-col {
    flex: 1;
    min-width: 0;
  }
  .title-row {
    display: flex;
    align-items: center;
    gap: var(--sp-3);
  }
  .doc-title {
    font: inherit;
    font-size: var(--fs-xl);
    color: var(--c-text);
    background: transparent;
    border: 1px solid transparent;
    border-radius: var(--radius-sm);
    padding: 2px var(--sp-2);
    max-width: 50vw;
  }
  .doc-title:hover {
    border-color: var(--c-border);
  }
  .doc-title:focus {
    outline: none;
    border-color: var(--c-accent);
  }
  .save {
    color: var(--c-text-2);
    font-size: var(--fs-sm);
    white-space: nowrap;
  }
  .save.err {
    color: var(--c-danger);
  }
  .badge {
    font-size: var(--fs-xs);
    padding: 2px var(--sp-3);
    border-radius: var(--radius-pill);
    background: var(--c-active);
    color: var(--c-active-text);
  }
  .menus {
    display: flex;
    flex-wrap: wrap;
  }
  .menubar-btn {
    font: inherit;
    font-size: var(--fs-md);
    color: var(--c-text);
    background: none;
    border: none;
    padding: 2px 7px;
    border-radius: var(--radius-sm);
    cursor: pointer;
    height: var(--h-menubar);
  }
  .menubar-btn:hover,
  .menubar-btn.open {
    background: var(--c-hover);
  }
  .menubar-pop {
    position: fixed;
    z-index: 1000;
  }
  .right {
    display: flex;
    align-items: center;
    gap: var(--sp-3);
  }
  .present-split {
    position: relative;
    display: flex;
  }
  .present-split .btn.primary:first-child {
    border-radius: var(--radius-pill) 0 0 var(--radius-pill);
    padding-right: var(--sp-4);
  }
  .present-split .caret {
    border-radius: 0 var(--radius-pill) var(--radius-pill) 0;
    padding: 0 var(--sp-3);
    border-left: 1px solid rgba(255, 255, 255, 0.35);
  }
  .present-pop {
    position: absolute;
    right: 0;
    top: calc(100% + 4px);
    z-index: 1000;
  }
  .titlebar.hosted {
    gap: .5rem;
    min-width: 0;
    flex-wrap: wrap;
    height: auto;
  }
  .titlebar.hosted .title-col { min-width: 0; }
  .titlebar.hosted .doc-title { max-width: 100%; }
  @container (max-width: 700px) {
    .titlebar.hosted .right { margin-inline-start: auto; }
    .titlebar.hosted .title-col { flex-basis: 100%; order: 1; }
    .titlebar.hosted .doc-title { flex: 1; min-width: 0; }
    .titlebar.hosted .menus { flex-wrap: wrap; max-width: 100%; overflow: visible; }
  }
  @media (max-width: 700px) {
    .save,
    .badge {
      display: none;
    }
    .menus {
      flex-wrap: nowrap;
      overflow-x: auto;
      scrollbar-width: none;
      max-width: calc(100vw - 150px);
    }
    .doc-title {
      max-width: calc(100vw - 170px);
    }
    .present-split .label {
      display: none;
    }
    .titlebar {
      padding-right: var(--sp-3);
    }
  }
</style>
