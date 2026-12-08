<script lang="ts">
  import { onMount } from 'svelte';
  import type { HostedPresentations, Summary, View } from './services';
  import type { Presentation } from '../model/types';
  import PageHeader from '../../../design-system/src/PageHeader.svelte';
  import LayoutSelector from '../../../design-system/src/LayoutSelector.svelte';
  import SlideView from '../render/SlideView.svelte';
  let { service, navigate, base }: { service: HostedPresentations; navigate: (path: string) => boolean; base: string } = $props();
  let entries = $state<Summary[]>([]);
  let previews = $state<Record<string, Presentation>>({});
  let search = $state('');
  let sort = $state('recent');
  const views: {id: View; label: string}[] = [
    {id: 'personal', label: 'My presentations'}, {id: 'recent', label: 'Recent'},
    {id: 'shared', label: 'Shared with me'}, {id: 'starred', label: 'Starred'},
  ];
  let view = $state<View>('recent');
  let grid = $state(false);
  let loading = $state(true);
  let busy = $state(false);
  let error = $state('');
  let offset = $state(0);
  let next = $state<number | null>(null);
  let selected = $state<Summary | null>(null);
  let choice = $state<'rename' | 'delete' | null>(null);
  let title = $state('');
  let sequence = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let dialog: HTMLDialogElement;
  const url = (id: string) => '/presentation/' + id;
  async function fetchPage(position: number) {
    clearTimeout(timer);
    const request = ++sequence;
    loading = true;
    error = '';
    try {
      const result = await service.page(search, sort, position, view);
      if (request !== sequence) return;
      entries = result.items;
      offset = position;
      next = result.next;
      previews = {};
      if (grid) void fetchPreviews(request, entries);
    } catch (failure) {
      if (request === sequence) error = (failure as Error).message;
    } finally {
      if (request === sequence) loading = false;
    }
  }
  async function fetchPreviews(request: number, page: Summary[]) {
    for (let first = 0; first < page.length && request === sequence; first += 4) {
      await Promise.all(page.slice(first, first + 4).map(async entry => {
        try {
          const preview = await service.thumbnail(entry);
          if (request === sequence) previews[entry.id] = preview;
        } catch { /* The presentation remains openable when its preview cannot be rendered. */ }
      }));
    }
  }
  function searchChanged() {
    clearTimeout(timer);
    sequence += 1;
    loading = true;
    timer = setTimeout(() => void fetchPage(0), 250);
  }
  async function task(run: () => Promise<void>) {
    busy = true;
    error = '';
    try { await run(); }
    catch (failure) { error = (failure as Error).message; }
    finally { busy = false; }
  }
  function closeActions(event: MouseEvent) {
    const details = (event.currentTarget as HTMLButtonElement).closest('details');
    if (details) {details.open = false; details.querySelector('summary')?.focus();}
  }
  function choose(entry: Summary, operation: 'rename' | 'delete') {
    selected = entry;
    choice = operation;
    title = entry.title;
    dialog.showModal();
  }
  async function confirm(event: SubmitEvent) {
    event.preventDefault();
    if (!selected) return;
    const entry = selected;
    await task(async () => {
      if (choice === 'rename') await service.rename(entry, title);
      else await service.remove(entry.id, entry.revision);
      dialog.close();
      await fetchPage(choice === 'delete' && entries.length === 1 ? Math.max(0, offset - 24) : offset);
    });
  }
  onMount(() => {
    void fetchPage(0);
    return () => { sequence++; clearTimeout(timer); };
  });
</script>

<section class="fp-library library" aria-label="Presentation library">
  {#snippet headingActions()}
    <button class="fp-button" data-variant="primary" disabled={busy} onclick={() => task(async () => {
      const created = await service.create();
      navigate(url(created.id));
    })}>New presentation</button>
  {/snippet}
  <PageHeader title="Presentations" actions={headingActions} />
  <nav aria-label="Presentation library views" class="views">
    {#each views as tab (tab.id)}
      <button aria-current={view === tab.id ? 'page' : undefined} onclick={() => { view = tab.id; void fetchPage(0); }}>{tab.label}</button>
    {/each}
  </nav>
  <div class="fp-toolbar fp-library-toolbar tools">
    <div class="fp-library-search search">
      <input class="fp-input" type="search" aria-label="Search presentations in this view" placeholder="Search presentations" bind:value={search} oninput={searchChanged} />
      {#if search}<button class="fp-button" type="button" onclick={() => { search = ''; void fetchPage(0); }}>Clear search</button>{/if}
    </div>
    <label>Sort by <select bind:value={sort} onchange={() => fetchPage(0)}><option value="recent">Last modified</option><option value="name">Name</option></select></label>
    <LayoutSelector label="Presentation layout" {grid} onchange={value => {
      grid = value;
      if (grid) void fetchPreviews(sequence, entries);
    }} />
  </div>
  {#if error}
    <p role="alert">{error} <button onclick={() => fetchPage(offset)}>Refresh</button></p>
  {/if}
  {#if loading}
    <p role="status">Loading presentations…</p>
  {:else if !entries.length}
    <div class="fp-library-empty empty"><h3>{search ? 'No matching presentations' : 'No presentations yet'}</h3><p>{search ? 'Try another name.' : 'Create a presentation to start editing slides.'}</p></div>
  {:else}
    {#if !grid}<div class="columns" aria-hidden="true"><span>Name</span><span>Last modified</span></div>{/if}
    <ul class:grid aria-label="Presentations">
      {#each entries as entry (entry.id)}
        <li>
          <a href={base + url(entry.id)} onclick={event => {
            if (!event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && navigate(url(entry.id))) event.preventDefault();
          }}>
            {#if grid}
              <div class="thumbnail" aria-hidden="true">
                {#if previews[entry.id]}<SlideView doc={previews[entry.id]} slide={previews[entry.id].slides[0]} width={224} />{/if}
              </div>
            {/if}
            <strong>{entry.title}</strong><time datetime={entry.updatedAt}>{new Date(entry.updatedAt).toLocaleDateString()}</time>
          </a>
          <!-- svelte-ignore a11y_no_noninteractive_element_interactions (Escape closes the native disclosure and restores focus.) -->
          <details name="presentation-actions" class="entry-actions"
            onkeydown={event => {
              if (event.key !== 'Escape') return;
              event.currentTarget.open = false;
              event.currentTarget.querySelector('summary')?.focus();
              event.stopPropagation();
            }}>
            <summary aria-label={'Actions for ' + entry.title} title="Presentation actions">⋯</summary>
            <div class="action-menu">
              <button disabled={busy} onclick={event => {
                closeActions(event);
                void task(async () => {await service.star(entry.id, !entry.starred); await fetchPage(offset);});
              }}>{entry.starred ? 'Remove star' : 'Star'}</button>
              {#if entry.role === 'owner'}
                <button disabled={busy} onclick={event => {closeActions(event); choose(entry, 'rename');}}>Rename</button>
                <button disabled={busy} onclick={event => {
                  closeActions(event); void task(async () => {await service.duplicate(entry); await fetchPage(0);});
                }}>Duplicate</button>
                <button disabled={busy} onclick={event => {closeActions(event); choose(entry, 'delete');}}>Delete</button>
              {/if}
            </div>
          </details>
        </li>
      {/each}
    </ul>
    {#if offset || next !== null}
      <nav aria-label="Presentation pages">
        <button disabled={offset === 0} onclick={() => fetchPage(offset - 24)}>Previous</button>
        <span>Page {1 + offset / 24}</span>
        <button disabled={next === null} onclick={() => next !== null && fetchPage(next)}>Next</button>
      </nav>
    {/if}
  {/if}
</section>

<dialog class="fp-dialog" bind:this={dialog} aria-labelledby="presentation-action">
  <form onsubmit={confirm}>
    <h2 id="presentation-action">{choice === 'rename' ? 'Rename presentation' : 'Delete presentation'}</h2>
    {#if choice === 'rename'}
      <label>Presentation name <input required maxlength={160} bind:value={title}/></label>
    {:else}<p>Delete {selected?.title}?</p>{/if}
    {#if error}<p role="alert">{error}</p>{/if}
    <div class="actions"><button type="button" onclick={() => dialog.close()}>Cancel</button><button class="fp-button" data-variant="primary" disabled={busy}>{choice === 'rename' ? 'Save name' : 'Delete presentation'}</button></div>
  </form>
</dialog>

<style>
  .library { color: var(--fp-color-text); font-family: var(--fp-font-ui); }
  .tools, nav, .actions, .columns { display: flex; align-items:center; gap:12px; }
  h2 { margin: 1rem 0; font-size: 1rem; }
  .tools {flex-wrap:wrap;} .search {display:flex;align-items:center;gap:.4rem;flex:1 1 16rem;min-width:0;}
  .search input {flex:1;min-width:0;} input:not(.fp-input), select, button:not(.fp-button) { font:inherit; color:inherit; border:1px solid var(--fp-color-control-border); background:var(--surface, #fff); border-radius:6px; padding:7px 9px; }
  button:not([disabled]) {cursor:pointer;}
  ul {list-style:none;margin:0;padding:0;} li {display:flex; min-width:0; align-items:center; justify-content:space-between; border-bottom:1px solid var(--fp-color-divider);}
  a {flex:1; min-width:0; color:inherit; text-decoration:none; display:grid; grid-template-columns:1fr 124px; align-items:center; padding:12px 6px;}
  a:hover strong {text-decoration:underline;} strong {overflow-wrap:anywhere;}
  .columns { padding:8px 10px; border-bottom:1px solid var(--divider); font-weight:600; } .columns span:first-child {flex:1;} .columns span:last-child {width:160px;}
  .grid {display:grid; grid-template-columns:repeat(auto-fill,minmax(min(100%, 280px),1fr));gap:12px;}
  .grid li {display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:end; border:1px solid var(--divider);border-radius:8px; padding:10px;}
  .grid a {display:flex;flex-direction:column;align-items:flex-start;gap:8px;}
  .thumbnail {width:224px;max-width:100%;min-height:126px;overflow:hidden;background:var(--hover);}
  .entry-actions { position:relative; flex:none; }
  .entry-actions summary { display:grid; place-items:center; cursor:pointer; list-style:none;
    width:2rem; height:2rem; border-radius:var(--radius); }
  .entry-actions summary::-webkit-details-marker { display:none; }
  .entry-actions summary:hover { background:var(--hover); }
  .action-menu { position:absolute; z-index:2; inset-inline-end:0; inset-block-start:100%;
    display:grid; min-width:8rem; padding:.25rem; background:var(--surface);
    border:1px solid var(--divider); border-radius:var(--radius); }
  .action-menu button { text-align:start; border:0; }
  .action-menu button:hover { background:var(--hover); }
  .empty {padding:36px 0;text-align:center;} nav {justify-content:center;margin-top:16px;}
  .views { justify-content:start; gap:0; margin:.75rem 0; overflow-x:auto; border-bottom:1px solid var(--divider); }
  .views button {
    flex:none; min-height:var(--control-height); padding:.3rem clamp(.4rem,1.25vw,.8rem);
    border:0; border-bottom:2px solid transparent; border-radius:0; background:transparent;
    color:var(--muted); white-space:nowrap;
  }
  .views button:hover { background:var(--hover); color:var(--text); }
  .views button[aria-current=page] { border-bottom-color:var(--accent); color:var(--accent); font-weight:580; }
  dialog {color:var(--text,#172033);background:var(--surface,#fff);border:1px solid var(--line);border-radius:8px;}
  dialog .actions {margin-top:18px;justify-content:flex-end;}
  @media(max-width:650px) { .library {padding:12px;} li {flex-wrap:wrap;} .columns {display:none;} .actions {padding:4px 0;} }
</style>
