<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { downloadOriginal } from '../office/common';
  import { attributeImportedReview } from '../office/review';
  import { documentWrite } from './documents';
  import { docxFormat } from '../office/docx';
  import { odtFormat } from '../office/odt';
  import { emptyDoc, docToJSON } from '../../model/document';
  import { Copy, Ellipsis, FileText, Grid3X3, List, Pencil, Plus, Search, Star, Trash2, Upload } from '@lucide/svelte';

  type Entry = {
    id: string; title: string; revision: number; updatedAt: string;
    role: 'owner' | 'editor' | 'commenter' | 'viewer'; starred: boolean; preview: string | null;
  };
  type View = 'personal' | 'recent' | 'shared' | 'starred';
  type Page = { items: Entry[]; nextCursor: string | null };
  let { request, navigate, base, actor }: {
    request: <T>(path: string, options?: RequestInit) => Promise<T>;
    navigate: (path: string) => boolean;
    base: string;
    actor: string;
  } = $props();

  const views: { id: View; label: string; empty: string }[] = [
    { id: 'personal', label: 'My documents', empty: 'Create a document to start writing.' },
    { id: 'recent', label: 'Recent', empty: 'Documents modified in the last 30 days appear here.' },
    { id: 'shared', label: 'Shared with me', empty: 'Documents others share with you appear here.' },
    { id: 'starred', label: 'Starred', empty: 'Star a document to keep it easy to find.' },
  ];
  const formatter = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  let view: View = $state('personal');
  let sort = $state('modified');
  let density = $state('list');
  let search = $state('');
  let page: Page = $state({items:[], nextCursor:null});
  let stack: (string | null)[] = $state([null]);
  let loading = $state(true);
  let fileInput: HTMLInputElement;
  let working = $state(false);
  let error = $state('');
  let notice = $state('');
  let original: File | undefined = $state();
  let menu = $state<string>();
  let editing: Entry | undefined = $state();
  let removing: Entry | undefined = $state();
  let title = $state('');
  let pending: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout>;
  let actionKey: string | undefined;
  let dialog: HTMLDialogElement | undefined = $state();
  let focusAfterDialog: HTMLButtonElement | null = null;
  const libraryId = $props.id();
  const tabId = (id: View) => libraryId + '-tab-' + id;
  const panelId = libraryId + '-panel';
  const titleId = libraryId + '-dialog-title';
  const menuId = (id: string) => libraryId + '-actions-' + id;

  $effect(() => {
    if (dialog && (editing || removing) && !dialog.open) dialog.showModal();
  });

  function selectView(next: View) {
    if (view === next) return;
    view = next;
    reset();
  }

  function tabKey(event: KeyboardEvent, index: number) {
    const last = views.length - 1;
    const target = event.key === 'Home' ? 0 : event.key === 'End' ? last :
      (event.key === 'ArrowUp' || event.key === 'ArrowLeft') ? (index + last) % views.length :
      (event.key === 'ArrowDown' || event.key === 'ArrowRight') ? (index + 1) % views.length : undefined;
    if (target === undefined) return;
    event.preventDefault();
    selectView(views[target].id);
    document.getElementById(tabId(views[target].id))?.focus();
  }

  async function openMenu(id: string, last = false) {
    menu = id;
    await tick();
    const items = menuItems(id);
    items.at(last ? -1 : 0)?.focus();
  }

  function menuItems(id: string) {
    return [...(document.getElementById(menuId(id))?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])];
  }

  function menuKey(event: KeyboardEvent, id: string) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      menu = undefined;
      document.getElementById(menuId(id) + '-trigger')?.focus();
      return;
    }
    const items = menuItems(id);
    if (!items.length) return;
    const current = items.indexOf(event.target as HTMLButtonElement);
    const last = items.length - 1;
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? last :
      event.key === 'ArrowDown' ? (current + 1) % items.length :
      event.key === 'ArrowUp' ? (current + last) % items.length : undefined;
    if (next === undefined) return;
    event.preventDefault();
    items[next]?.focus();
  }

  function dismissOutside(event: PointerEvent) {
    if (menu && !event.composedPath().some(node => node instanceof HTMLElement && node.dataset.libraryMenu === menu)) {
      menu = undefined;
    }
  }

  function openDialog(entry: Entry, action: 'rename' | 'delete') {
    focusAfterDialog = document.getElementById(menuId(entry.id) + '-trigger') as HTMLButtonElement | null;
    menu = undefined;
    error = '';
    if (action === 'rename') {
      editing = entry;
      title = entry.title;
    } else {
      removing = entry;
    }
  }

  function closeDialog() {
    if (dialog?.open) dialog.close();
    editing = undefined;
    removing = undefined;
    if (focusAfterDialog?.isConnected) focusAfterDialog.focus();
    focusAfterDialog = null;
  }

  const current = $derived(views.find(item => item.id === view)!);
  const editorPath = (id: string) => '/document/' + id;
  async function load() {
    pending?.abort();
    const controller = new AbortController();
    pending = controller;
    loading = true;
    error = '';
    const query = new URLSearchParams({ view, sort, search:search.trim() });
    const after = stack.at(-1);
    if (after) query.set('after', after);
    try {
      const result = await request<Page>('/library?' + query, { signal: controller.signal });
      if (!controller.signal.aborted) page = result;
    } catch {
      if (!controller.signal.aborted) error = 'Documents could not be loaded. Try again.';
    } finally {
      if (!controller.signal.aborted) loading = false;
    }
  }
  onMount(() => {
    try { density = localStorage.getItem('fp.documents.library') === 'grid' ? 'grid' : 'list'; } catch { /* optional preference */ }
    void load();
    return () => { pending?.abort(); clearTimeout(timer); };
  });
  function reset() {
    stack = [null];
    menu = undefined;
    clearTimeout(timer);
    void load();
  }
  function changeSearch() {
    clearTimeout(timer);
    pending?.abort();
    loading = true;
    timer = setTimeout(reset, 250);
  }
  function changeDensity(next: string) {
    density = next;
    try { localStorage.setItem('fp.documents.library', next); } catch { /* optional preference */ }
  }
  function next() {
    if (!page.nextCursor) return;
    stack = [...stack, page.nextCursor];
    void load();
  }
  function previous() {
    stack = stack.slice(0, -1);
    void load();
  }

  function headers(key: string, revision?: number) {
    const value = new Headers({'Content-Type':'application/json','Idempotency-Key':key});
    if (revision !== undefined) value.set('If-Match', '"' + revision + '"');
    return value;
  }
  async function create() {
    working = true;
    error = '';
    actionKey ??= crypto.randomUUID();
    try {
      const receipt = await request<{id:string}>('/documents', {
        method:'POST', headers:headers(actionKey),
        body:JSON.stringify({title:'Untitled document',content:docToJSON(emptyDoc())}),
      });
      actionKey = undefined;
      navigate(editorPath(receipt.id));
    } catch {
      error = 'The document could not be created. Try again.';
    } finally {
      working = false;
    }
  }
  async function importOffice(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file || working) return;

    original = file;
    working = true;
    error = '';
    notice = '';
    try {
      const format = [docxFormat, odtFormat].find(item => file.name.toLowerCase().endsWith('.' + item.extension));
      if (!format?.import) throw new Error('Choose a Word (.docx) or OpenDocument (.odt) file.');
      const result = await format.import(file, file.name);
      if (result.warnings?.length && !window.confirm(result.warnings.join('\n') + '\n\nContinue importing?')) {
        notice = 'Import canceled. Your original file is still available.';
        return;
      }
      const title = result.title?.replace(/[\u0000-\u001f\u007f]/g, '').trim() || 'Imported document';
      if (new TextEncoder().encode(title).length > 256) throw new Error('Shorten the filename before importing.');
      const receipt = await request<{id:string}>('/documents', {
        method: 'POST',
        headers: headers(crypto.randomUUID()),
        body: documentWrite(title, attributeImportedReview(result.content, actor), result.comments),
      });
      original = undefined;
      navigate(editorPath(receipt.id));
    } catch (reason) {
      error = reason instanceof Error ? reason.message : 'The document could not be imported.';
    } finally {
      working = false;
    }
  }

  async function change(entry: Entry, operation: 'rename' | 'duplicate' | 'delete' | 'star') {
    working = true;
    error = '';
    notice = '';
    menu = undefined;
    try {
      const query = new URLSearchParams({id:entry.id});
      if (operation === 'star') {
        await request('/stars/' + entry.id, {method:entry.starred ? 'DELETE' : 'PUT'});
      } else if (operation === 'delete') {
        await request('/documents?' + query, {method:'DELETE',headers:headers(crypto.randomUUID(),entry.revision)});
        closeDialog();
        notice = 'Document deleted.';
      } else {
        query.set('operation',operation);
        const result = await request<{id:string}>('/documents?' + query, {
          method:operation === 'duplicate' ? 'POST' : 'PUT',headers:headers(crypto.randomUUID(),entry.revision),
          body:operation === 'rename' ? JSON.stringify({title}) : undefined,
        });
        if (operation === 'duplicate') {
          navigate(editorPath(result.id));
          return;
        }
        closeDialog();
        notice = 'Document renamed.';
      }
      await load();
    } catch {
      error = 'The change could not be saved. The document may have changed. Refresh and try again.';
    } finally {
      working = false;
    }
  }
</script>

<svelte:window onpointerdown={dismissOutside}/>

<section class="fp-library-workspace document-library" aria-labelledby="library-heading">
  <aside class="fp-library-navigation" aria-label="Document library navigation">
    <div class="fp-actions library-heading-actions">
      <button type="button" class="fp-button library-button" data-variant="primary" disabled={working} onclick={create}><Plus size={17}/> New document</button>
      <button type="button" class="fp-button library-button" disabled={working} onclick={() => fileInput.click()}><Upload size={17}/> Import document</button>
      <input type="file" accept=".docx,.odt" hidden bind:this={fileInput} onchange={importOffice}/>
    </div>
    <div class="library-tabs" role="tablist" aria-orientation="vertical" aria-label="Document views">
      {#each views as item, index (item.id)}
        <button type="button" role="tab" id={tabId(item.id)} aria-controls={panelId}
          aria-selected={view===item.id} tabindex={view===item.id ? 0 : -1}
          onclick={() => selectView(item.id)} onkeydown={event => tabKey(event,index)}>{item.label}</button>
      {/each}
    </div>
  </aside>
  <div class="fp-library">
    <header class="fp-page-header library-heading">
      <h1 id="library-heading">Documents</h1>
    </header>
    <div class="fp-toolbar fp-library-toolbar library-toolbar">
      <label class="fp-library-search library-search">
        <Search size={17}/><span class="visually-hidden">Search documents in this view by name</span>
        <input class="fp-input" type="search" placeholder="Search documents" bind:value={search} oninput={changeSearch}/>
      </label>
      {#if search}
        <button type="button" class="fp-button" onclick={() => { search = ''; reset(); }}>Clear search</button>
      {/if}
      <label class="library-sort"><span>Sort by</span>
        <select bind:value={sort} onchange={reset}><option value="modified">Last modified</option><option value="name">Name</option></select>
      </label>
      <div class="library-layout" role="group" aria-label="Document layout">
        <button type="button" class="fp-button library-icon" data-icon-only aria-label="List view" title="List view" aria-pressed={density==='list'} onclick={() => changeDensity('list')}><List size={17}/></button>
        <button type="button" class="fp-button library-icon" data-icon-only aria-label="Grid view" title="Grid view" aria-pressed={density==='grid'} onclick={() => changeDensity('grid')}><Grid3X3 size={17}/></button>
      </div>
    </div>

    <div role="tabpanel" id={panelId} aria-labelledby={tabId(view)} aria-busy={loading}>
      {#if error && !editing && !removing}
        <div class="library-error" role="alert"><span>{error}</span><button class="fp-button library-button" type="button" onclick={reset}>Refresh</button></div>
      {/if}
      {#if notice}<p class="library-notice" role="status">{notice}</p>{/if}
      {#if original && (error || notice)}
        <button type="button" class="fp-button library-button" onclick={() => original && downloadOriginal(original)}>Download original</button>
      {/if}
      {#if loading}
        <p role="status" class="library-status">Loading documents…</p>
      {:else if !page.items.length && !error}
        <div class="fp-library-empty library-empty">
          <span class="document-glyph"><FileText size={25}/></span>
          <h2>{search.trim() ? 'No matching documents' : 'No documents here yet'}</h2>
          <p>{search.trim() ? 'Try a different document name.' : current.empty}</p>
        </div>
      {:else if page.items.length}
        {#if density==='list'}
          <div class="library-list-header" aria-hidden="true"><span>Name</span><span>Last modified</span></div>
        {/if}
        <ul class="library-results" class:grid={density==='grid'} aria-label={current.label}>
          {#each page.items as entry (entry.id)}
            <li>
              <a class="library-open" href={base + editorPath(entry.id)} onclick={(event) => {
                if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
                if (navigate(editorPath(entry.id))) event.preventDefault();
              }}>
                {#if density === 'grid'}
                  <div class="library-thumbnail" aria-hidden="true">
                    <div class="paper"><strong>{entry.title}</strong>{#if entry.preview}<p>{entry.preview}</p>{:else}<FileText size={28}/>{/if}</div>
                  </div>
                {:else}
                  <span class="document-glyph" aria-hidden="true"><FileText size={17}/></span>
                {/if}
                <span class="library-name">{entry.title}</span>
                <time datetime={entry.updatedAt}>{formatter.format(new Date(entry.updatedAt))}</time>
              </a>
              <button type="button" class="library-icon favorite" aria-label={entry.starred ? 'Unstar ' + entry.title : 'Star ' + entry.title}
                title={entry.starred ? 'Unstar' : 'Star'} aria-pressed={entry.starred} disabled={working} onclick={() => change(entry,'star')}>
                <Star size={17} fill={entry.starred ? 'currentColor' : 'none'}/>
              </button>
              <div class="library-actions" data-library-menu={entry.id} onfocusout={event => {
                if (menu===entry.id && event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) menu=undefined;
              }}>
                <button type="button" class="fp-button library-icon" data-icon-only id={menuId(entry.id) + '-trigger'} aria-label={'Actions for ' + entry.title}
                  title="Document actions" aria-haspopup="menu" aria-expanded={menu===entry.id} aria-controls={menu===entry.id ? menuId(entry.id) : undefined}
                  onkeydown={event => {
                    if (event.key==='ArrowDown' || event.key==='ArrowUp') { event.preventDefault(); void openMenu(entry.id,event.key==='ArrowUp'); }
                  }}
                  onclick={() => { if (menu===entry.id) menu=undefined; else void openMenu(entry.id); }}>
                  <Ellipsis size={19}/>
                </button>
                {#if menu === entry.id}
                  <div class="library-menu" id={menuId(entry.id)} role="menu" tabindex="-1" aria-labelledby={menuId(entry.id) + '-trigger'}
                    onkeydown={event => menuKey(event,entry.id)}>
                    {#if ['owner','editor'].includes(entry.role)}
                      <button type="button" role="menuitem" tabindex="-1" onclick={() => openDialog(entry,'rename')}><Pencil size={16}/> Rename</button>
                    {/if}
                    <button type="button" role="menuitem" tabindex="-1" disabled={working} onclick={() => change(entry,'duplicate')}><Copy size={16}/> Duplicate</button>
                    {#if entry.role === 'owner'}
                      <button type="button" role="menuitem" tabindex="-1" class="danger" onclick={() => openDialog(entry,'delete')}><Trash2 size={16}/> Delete</button>
                    {/if}
                  </div>
                {/if}
              </div>
            </li>
          {/each}
        </ul>
      {/if}
      {#if stack.length > 1 || page.nextCursor}
        <nav class="library-pages" aria-label="Document pages">
          <button type="button" class="fp-button library-button" disabled={stack.length < 2 || loading} onclick={previous}>Previous</button>
          <span>Page {stack.length}</span>
          <button type="button" class="fp-button library-button" disabled={!page.nextCursor || loading} onclick={next}>Next</button>
        </nav>
      {/if}
    </div>

    {#if editing || removing}
      <dialog bind:this={dialog} aria-labelledby={titleId} onclose={closeDialog}>
        <form onsubmit={event => {
          event.preventDefault();
          if (working) return;
          if (editing && title.trim()) void change(editing,'rename');
          else if (removing) void change(removing,'delete');
        }}>
          <h2 id={titleId}>{editing ? 'Rename document' : 'Delete document?'}</h2>
          {#if editing}
            <label class="library-rename">Document name <input required maxlength="256" bind:value={title}/></label>
          {:else if removing}
            <p>Delete “{removing.title}” from Documents?</p>
          {/if}
          {#if error}<p role="alert">{error}</p>{/if}
          <footer>
            <button class="fp-button library-button" type="button" onclick={() => dialog?.close()}>Cancel</button>
            <button class="fp-button library-button" data-variant={removing ? "destructive" : "primary"}
              type="submit" disabled={working || (!!editing && !title.trim())}>{editing ? 'Save name' : 'Delete'}</button>
          </footer>
        </form>
      </dialog>
    {/if}
  </div>
</section>

<style>
  .document-library { color: var(--fp-color-text, var(--text)); }
  .library-heading-actions { display: grid; }
  .library-heading-actions [data-variant=primary] { justify-content: start; }
  .library-heading-actions button:not([data-variant]) { justify-content: start; }
  .library-heading { align-items:center; }
  h1 { margin: 0; font-size: clamp(1.45rem, 2.2vw, 1.85rem); font-weight: 700; letter-spacing: -.035em; line-height: 1.2; }
  .library-button { white-space: nowrap; }
  .library-icon[aria-expanded=true] { color:var(--accent); background:var(--selected); }
  .library-tabs { display: grid; gap: .15rem; }
  .library-tabs button {
    appearance: none; font: inherit; font-weight: 560; cursor: pointer; text-align: start;
    min-block-size: var(--control-height); padding: .3rem .75rem;
    border: 0; border-radius: var(--radius); color: var(--text); background: transparent;
  }
  .library-tabs button:hover { background:var(--hover); }
  .library-tabs [aria-selected=true] { background:var(--selected); color:var(--accent); font-weight:680; }
  .library-search { position:relative; }
  .library-search :global(svg) { position:absolute; top:50%; inset-inline-start:.65rem; transform:translateY(-50%); color:var(--muted); pointer-events:none; }
  .library-search input { width:100%; padding-inline-start:2.1rem; }
  .library-search input::placeholder { color:var(--muted); opacity:1; }
  .library-sort, .library-layout { display:flex; align-items:center; }
  .library-sort { gap:.4rem; font-weight:580; color:var(--muted); white-space:nowrap; }
  .library-sort select { width:auto; font-weight:500; min-width:0; }
  .library-layout { margin-inline-start:auto; }
  .library-layout button:first-child { border-start-end-radius:0; border-end-end-radius:0; }
  .library-layout button:last-child { margin-inline-start:-1px; border-start-start-radius:0; border-end-start-radius:0; }
  .library-layout :focus-visible { z-index:1; }
  .library-notice { color:var(--success); margin:.5rem 0; }
  .library-error { display:flex; align-items:center; flex-wrap:wrap; gap:.65rem; margin:.5rem 0; color:var(--danger); }
  .library-status { color:var(--muted); padding:2rem 1rem; text-align:center; }
  .library-empty .document-glyph { width:2.75rem; height:2.75rem; margin-bottom:.35rem; }
  .library-empty h2 { margin:0; color:var(--text); font-size:1.12rem; }
  .library-empty p { margin:0; }
  .library-list-header {
    display:grid; grid-template-columns:minmax(0,1fr) minmax(8rem,10rem) calc(2 * var(--control-height) + .7rem);
    padding:.45rem .7rem; color:var(--muted); font-size:.82rem; font-weight:650;
  }
  .library-results { list-style:none; margin:0; padding:0; }
  .library-results:not(.grid) { border:1px solid var(--divider); border-radius:var(--radius); }
  li { display:grid; grid-template-columns:minmax(0,1fr) var(--control-height) var(--control-height); align-items:center; column-gap:.35rem; padding:.35rem .65rem; min-width:0; background:var(--surface); }
  li:first-child { border-start-start-radius:var(--radius); border-start-end-radius:var(--radius); }
  li:last-child { border-end-start-radius:var(--radius); border-end-end-radius:var(--radius); }
  li + li { border-top:1px solid var(--divider); }
  .library-open {
    display:grid; grid-template-columns:2rem minmax(0,1fr) minmax(8rem,10rem); align-items:center;
    gap:.1rem .65rem; min-width:0; min-height:2.15rem; padding:.2rem 0; text-decoration:none; color:var(--text);
  }
  .library-open:hover .library-name { text-decoration:underline; color:var(--accent); }
  .document-glyph { display:grid; place-items:center; width:2rem; height:2rem; border-radius:var(--radius); background:var(--selected); color:var(--accent); }
  .library-name { overflow-wrap:anywhere; font-weight:650; }
  time { font-size:.83rem; color:var(--muted); }
  li .library-icon:not([aria-pressed=true]):not([aria-expanded=true]) { border-color:transparent; background:transparent; color:var(--muted); }
  li .library-icon:not([aria-pressed=true]):not([aria-expanded=true]):hover { color:var(--text); background:var(--hover); }
  li .favorite[aria-pressed=true] { background:transparent; border-color:transparent; }
  .library-actions { position:relative; }
  .library-menu {
    position:absolute; inset-inline-end:0; inset-block-start:calc(100% + .3rem); z-index:2; min-width:10rem;
    padding:.25rem; border:1px solid var(--divider); border-radius:var(--radius);
    background:var(--surface); box-shadow:0 .35rem 1rem #0003; display:grid;
  }
  .library-menu button {
    display:flex; align-items:center; gap:.55rem; border:0; background:transparent; cursor:pointer;
    color:var(--text); min-height:var(--control-height); padding:.3rem .65rem; text-align:start;
    border-radius:var(--radius); white-space:nowrap;
  }
  .library-menu button:hover, .library-menu button:focus-visible { background:var(--hover); }
  .library-menu .danger { color:var(--danger); }
  .grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(min(100%,12.5rem),1fr)); gap:.8rem; }
  .grid li { border:1px solid var(--divider); border-radius:var(--radius); align-content:start; padding:.45rem; row-gap:.25rem; }
  .grid .library-open { grid-column:1 / -1; grid-template-columns:minmax(0,1fr); gap:.15rem; padding:0; }
  .grid .library-name, .grid time { padding-inline:.25rem; }
  .grid .favorite { grid-column:2; }
  .library-thumbnail { display:grid; place-items:center; min-height:8.4rem; padding:.85rem; background:var(--canvas); border-radius:var(--radius); margin-bottom:.25rem; }
  .paper {
    display:grid; align-content:start; gap:.2rem; width:min(100%,8.2rem); height:6.5rem; padding:.65rem; overflow:hidden;
    border:1px solid var(--divider); border-radius:.2rem; background:var(--surface); color:var(--text); font-family:Georgia,serif; font-size:.65rem;
  }
  .paper strong, .paper p { overflow:hidden; overflow-wrap:anywhere; display:-webkit-box; -webkit-box-orient:vertical; }
  .paper strong { line-clamp:2; -webkit-line-clamp:2; }
  .paper p { margin:0; color:var(--muted); line-clamp:4; -webkit-line-clamp:4; }
  .paper :global(svg) { margin:.5rem auto; color:var(--muted); }
  .library-pages { display:flex; justify-content:center; align-items:center; gap:.6rem; margin-top:1rem; color:var(--muted); }
  dialog { width:min(27rem,calc(100% - 2rem)); padding:1rem 1.15rem; }
  dialog h2 { margin:0 0 .7rem; font-size:1.15rem; color:var(--text); }
  dialog [role=alert] { color:var(--danger); }
  .library-rename { display:grid; gap:.35rem; }
  dialog footer { display:flex; justify-content:end; gap:.5rem; margin-top:1rem; }
  .visually-hidden { position:absolute; width:1px; height:1px; overflow:hidden; clip-path:inset(50%); white-space:nowrap; }
  @media(max-width: 43rem) {
    .library-heading-actions { display: flex; }
    .library-tabs { display: flex; overflow-x: auto; }
    .library-tabs button { flex: none; font-size:.87rem; }
    .library-search { flex:1 0 100%; max-width:none; }
    .library-list-header { display:none; }
    .library-results:not(.grid) .library-open { grid-template-columns:2rem minmax(0,1fr); }
    .library-results:not(.grid) .document-glyph { grid-row:span 2; }
    .library-results:not(.grid) time { grid-column:2; }
  }
</style>
