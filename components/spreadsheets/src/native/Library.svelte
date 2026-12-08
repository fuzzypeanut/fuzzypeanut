<script lang="ts">
  import {onMount} from 'svelte';
  import LayoutSelector from '../../../design-system/src/LayoutSelector.svelte';
  import RecipientPicker, {type ShareRecipient} from '../../../design-system/src/RecipientPicker.svelte';
  import {Workbook} from '../model/workbook';
  import {api, change, type Request, type Summary} from './services';
  let {request,navigate,base}:{request:Request;navigate:(path:string)=>boolean;base:string}=$props();
  let search=$state('');
  let sort=$state('modified');
  let grid=$state(false);
  const views = [['personal','My workbooks'],['recent','Recent'],['shared','Shared with me'],['starred','Starred']] as const;
  let view=$state<(typeof views)[number][0]>('personal');
  type Grant={recipient?:string; groupId?:string; displayName?:string; disambiguator?:string; role:'viewer'|'commenter'|'editor'};
  let grants=$state<Grant[]>([]);
  let sharing=$state<Summary>();
  let principal=$state<ShareRecipient>();
  let pickerKey=$state(0);
  let shareRole=$state<Grant['role']>('viewer');
  let shareError=$state('');
  let sharingBusy=$state(false);
  let shareDialog:HTMLDialogElement;
  let page=$state<{items:Summary[];nextCursor:string|null}>({items:[],nextCursor:null});
  let stack=$state<(string|null)[]>([null]);
  let error=$state('');
  let pending=$state(true);
  let action=$state<{entry:Summary;kind:'rename'|'delete'}>();
  let name=$state('');
  let dialog:HTMLDialogElement;
  let timer:ReturnType<typeof setTimeout>;
  let latest=0;
  const time=new Intl.DateTimeFormat(undefined,{dateStyle:'medium',timeStyle:'short'});
  const path=(id:string)=>'/workbook/'+id;
  const resource=(id:string)=>api+'?id='+id;

  async function load() {
    const wanted=++latest;
    pending=true;
    error='';
    const query=new URLSearchParams({search,sort,view});
    const cursor=stack.at(-1);
    if (cursor) query.set('after',cursor);
    try {
      const result=await request<typeof page>(api+'?'+query);
      if (wanted===latest) page=result;
    } catch {
      if (wanted===latest) error='Could not load workbooks. Refresh to try again.';
    } finally {
      if (wanted===latest) pending=false;
    }
  }
  function reset() {
    clearTimeout(timer);
    stack=[null];
    void load();
  }
  function scheduleSearch() {
    clearTimeout(timer);
    ++latest;
    pending=true;
    timer=setTimeout(reset,180);
  }
  onMount(()=>{void load();return ()=>clearTimeout(timer);});
  async function create() {
    try {
      const content=Workbook.blank().toJSON();
      const {id}=await change<Summary>(request,api,'POST',{title:content.title,content});
      navigate(path(id));
    } catch {error='Could not create a workbook.';}
  }
  async function duplicate(entry:Summary) {
    try {
      const {id}=await change<Summary>(request,resource(entry.id)+'&operation=duplicate','POST',undefined,entry.revision);
      navigate(path(id));
    } catch {error='Could not duplicate this workbook. Refresh and try again.';}
  }
  async function star(entry:Summary) {
    try {
      await change(request,resource(entry.id)+'&operation=star',entry.starred?'DELETE':'PUT');
      await load();
    } catch {error='Could not update the star.';}
  }

  async function openSharing(entry:Summary) {
    sharing=entry;
    principal=undefined;
    pickerKey+=1;
    grants=[];
    shareError='';
    shareRole='viewer';
    shareDialog.showModal();
    await refreshSharing(entry.id);
  }

  async function refreshSharing(id:string) {
    sharingBusy=true;
    try { grants=(await request<{entries:Grant[]}>(resource(id)+'&operation=sharing')).entries; }
    catch {shareError='Could not load workbook access.';}
    finally {sharingBusy=false;}
  }

  async function saveGrant(grant:{recipient?:string;groupId?:string;role:Grant['role']|'revoked'}) {
    if (!sharing) return;
    const id=sharing.id;
    shareError='';
    sharingBusy=true;
    try {
      await change(request,resource(id)+'&operation=sharing','PUT',grant);
      principal=undefined;
    pickerKey+=1;
      await refreshSharing(id);
    } catch {shareError='Could not change access. The recipient may no longer be eligible.';}
    finally {sharingBusy=false;}
  }
  function open(entry:Summary,kind:'rename'|'delete') {
    name=entry.title;
    action={entry,kind};
    dialog.showModal();
  }
  async function confirm(event:SubmitEvent) {
    event.preventDefault();
    if (!action) return;
    const {entry,kind}=action;
    try {
      await (kind==='delete'
        ? change(request,resource(entry.id),'DELETE',undefined,entry.revision)
        : change(request,resource(entry.id)+'&operation=rename','PUT',{title:name},entry.revision));
      dialog.close();
      reset();
    } catch {error='The workbook could not be changed. It may have a newer revision.';}
  }
</script>

<section class="fp-library library" aria-labelledby="library-heading">
  <header class="fp-page-header"><h1 id="library-heading">Spreadsheets</h1><button class="fp-button" data-variant="primary" onclick={create}>＋ New workbook</button></header>
  <nav class="sections" aria-label="Workbook views">
    {#each views as [id,label] (id)}
      <button type="button" aria-current={view===id?'page':undefined} onclick={()=>{view=id;reset();}}>{label}</button>
    {/each}
  </nav>
  <div class="fp-toolbar fp-library-toolbar toolbar">
    <div class="fp-library-search search">
      <input class="fp-input" type="search" aria-label="Search workbooks in this view" placeholder="Search workbooks" maxlength="256" bind:value={search}
        oninput={scheduleSearch}>
      {#if search}<button class="fp-button" type="button" onclick={() => { search = ''; reset(); }}>Clear search</button>{/if}
    </div>
    <label>Sort by <select bind:value={sort} onchange={reset}><option value="modified">Last modified</option><option value="name">Name</option></select></label>
    <div class="views"><LayoutSelector label="Workbook layout" {grid} onchange={value => grid = value} /></div>
  </div>
  {#if error}<p role="alert">{error} <button onclick={load}>Refresh</button></p>{/if}
  {#if pending}<p role="status">Loading workbooks…</p>
  {:else if !page.items.length && !error}
    <div class="fp-library-empty empty"><h2>{search?'No matching workbooks':view==='starred'?'No starred workbooks':view==='shared'?'No shared workbooks':'No workbooks yet'}</h2><p>{search?'Try a different workbook name.':view==='starred'?'Star a workbook to find it here.':view==='shared'?'Workbooks shared with you appear here.':'Create a workbook to start organizing your data.'}</p></div>
  {:else}
    <ul class:grid>
      {#each page.items as entry (entry.id)}
        <li>
          <a href={base+path(entry.id)} onclick={event=>{if(!event.ctrlKey&&!event.metaKey&&!event.shiftKey&&!event.altKey&&navigate(path(entry.id))) event.preventDefault();}}>
            {#if grid && entry.preview.length}
              <span class="preview" aria-hidden="true">
                {#each entry.preview.flat() as cell,index (index)}<span>{cell}</span>{/each}
              </span>
            {:else}<span class="glyph" aria-hidden="true">▦</span>{/if}<strong>{entry.title}</strong><time datetime={entry.updatedAt}>{time.format(new Date(entry.updatedAt))}</time>
          </a>
          <button class="star" aria-pressed={entry.starred} aria-label={(entry.starred?'Unstar ':'Star ')+entry.title} onclick={()=>star(entry)}>{entry.starred?'★':'☆'}</button>
          {#if entry.role==='owner'}<details><summary aria-label={'Actions for '+entry.title}>⋯</summary><div>
            <button onclick={()=>openSharing(entry)}>Share</button>
            <button onclick={()=>open(entry,'rename')}>Rename</button>
            <button onclick={()=>duplicate(entry)}>Duplicate</button>
            <button onclick={()=>open(entry,'delete')}>Delete</button>
          </div></details>{/if}
        </li>
      {/each}
    </ul>
  {/if}
  {#if page.nextCursor || stack.length>1}
    <nav aria-label="Workbook pages">
      <button disabled={pending||stack.length===1} onclick={()=>{stack=stack.slice(0,-1);void load();}}>Previous</button>
      <span>Page {stack.length}</span>
      <button disabled={pending||!page.nextCursor} onclick={()=>{stack=[...stack,page.nextCursor];void load();}}>Next</button>
    </nav>
  {/if}
</section>
<dialog class="fp-dialog" bind:this={dialog} aria-labelledby="workbook-change-title">
  <form onsubmit={confirm}>
    <h2 id="workbook-change-title">{action?.kind==='delete'?'Delete workbook?':'Rename workbook'}</h2>
    {#if action?.kind==='rename'}<label>Workbook name <input required maxlength="256" bind:value={name}></label>
    {:else}<p>Delete “{action?.entry.title}” from your library?</p>{/if}
    {#if error}<p role="alert">{error}</p>{/if}
    <footer><button type="button" onclick={()=>dialog.close()}>Cancel</button><button class="fp-button" data-variant="primary" type="submit">{action?.kind==='delete'?'Delete':'Save name'}</button></footer>
  </form>
</dialog>

<dialog class="fp-dialog" bind:this={shareDialog} aria-labelledby="workbook-share-title">
  <form onsubmit={event => {
    event.preventDefault();
    if (principal) void saveGrant({[principal.kind==='account'?'recipient':'groupId']:principal.id, role:shareRole});
  }}>
    <h2 id="workbook-share-title">Share {sharing?.title}</h2>
    {#key pickerKey}
      <RecipientPicker disabled={sharingBusy} search={(query,cursor,signal) => request(api+'/'+sharing!.id+'/recipients',{
        method:'POST',headers:{'Content-Type':'application/json'},signal,body:JSON.stringify({query,cursor}),
      })} onselect={value => principal = value} />
    {/key}
    <label>Permission <select class="fp-input" bind:value={shareRole}><option value="viewer">Viewer</option><option value="commenter">Commenter</option><option value="editor">Editor</option></select></label>
    {#if grants.length}
      <ul aria-label="People and groups with access">
        {#each grants as grant (grant.recipient??grant.groupId)}
          {@const label=[grant.displayName ?? (grant.groupId ? 'Unavailable group' : 'Unavailable person'),grant.disambiguator].filter(Boolean).join(' · ')}
          <li><span>{label} · {grant.role}</span>
            <button type="button" aria-label={'Remove access for '+label} disabled={sharingBusy}
              onclick={()=>saveGrant({recipient:grant.recipient,groupId:grant.groupId,role:'revoked'})}>Remove access</button></li>
        {/each}
      </ul>
    {/if}
    {#if shareError}<p role="alert">{shareError}</p>{/if}
    <footer class="fp-actions"><button class="fp-button" type="button" onclick={()=>shareDialog.close()}>Done</button><button class="fp-button" data-variant="primary" disabled={sharingBusy || !principal}>Grant access</button></footer>
  </form>
</dialog>

<style>
  .sections {flex-wrap:wrap;justify-content:flex-start;border-bottom:1px solid var(--line);gap:.25rem;margin:0 0 1rem;}
  .sections button {border:none;border-radius:0;background:transparent;border-bottom:2px solid transparent;}
  .sections button[aria-current] {color:var(--accent);border-bottom-color:var(--accent);}
  .star {font-size:1.15rem;padding-inline:.45rem;}
  .star[aria-pressed="true"] {color:var(--accent);}

  .library {color:var(--fp-color-text);font-family:var(--fp-font-ui); }
  header,.toolbar,footer,nav {display:flex;align-items:center;gap:.65rem;}
  header {justify-content:space-between;margin-bottom:1.25rem;}
  h1 {margin:0;font-size:clamp(1.45rem,2.2vw,1.85rem);letter-spacing:-.03em;}
  h2 {font-size:1.12rem;}

  .toolbar input::placeholder {color:var(--muted);opacity:1;}
  .search {display:flex;align-items:center;gap:.4rem;flex:1 1 16rem;max-width:24rem;min-width:0;}
  .search input {flex:1;min-width:0;}
  label,button {white-space:nowrap;}
  button:not(.fp-button) {border:1px solid var(--line);border-radius:var(--radius);padding:.25rem .75rem;color:var(--text);background:var(--surface);min-height:var(--control-height);cursor:pointer;}
  button:not(.fp-button):disabled {opacity:.65;cursor:default;}
  button:not(.fp-button):hover,.views button[aria-pressed=true] {background:var(--selected);color:var(--accent);}
  .views {margin-inline-start:auto;display:flex;}
  .empty {background:var(--surface);border:1px solid var(--divider);border-radius:var(--radius);padding:2rem;text-align:center;color:var(--muted);}
  ul {list-style:none;padding:0;margin:0;border:1px solid var(--divider);border-radius:var(--radius);}
  li {display:flex;align-items:center;min-width:0;gap:.5rem;padding:.4rem .65rem;background:var(--surface);}
  li+li {border-top:1px solid var(--divider);}
  a {flex:1;display:grid;grid-template-columns:2rem minmax(0,1fr) minmax(8rem,10rem);align-items:center;gap:.55rem;color:var(--text);text-decoration:none;}
  strong {overflow-wrap:anywhere;}
  a:hover strong {text-decoration:underline;color:var(--accent);}
  .glyph {height:2rem;display:grid;place-items:center;background:var(--selected);color:var(--accent);border-radius:var(--radius);}
  time {color:var(--muted);font-size:.83rem;}
  details {position:relative;}
  summary {cursor:pointer;list-style:none;padding:.2rem .4rem;border-radius:var(--radius);}
  details div {z-index:2;position:absolute;inset-inline-end:0;display:grid;background:var(--surface);border:1px solid var(--divider);border-radius:var(--radius);padding:.2rem;min-width:8rem;}
  details button {border:0;text-align:start;}
  .grid {display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,12rem),1fr));gap:.65rem;border:0;}
  .grid li {border:1px solid var(--divider);border-radius:var(--radius);align-items:start;}
  .grid a {grid-template-columns:minmax(0,1fr);}
  .grid .glyph {height:5rem;font-size:2rem;}
  .grid .preview {height:5rem;display:grid;grid-template:repeat(3,1fr)/repeat(4,minmax(0,1fr));background:var(--selected);}
  .preview span {padding:.25rem;border:1px solid var(--divider);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:.75rem;}
  nav,footer {justify-content:end;margin-top:1rem;}
  @media(max-width:40rem) {
    .toolbar input {flex:1 0 100%;max-width:none;}
    ul:not(.grid) a {grid-template-columns:2rem minmax(0,1fr);}
    ul:not(.grid) .glyph {grid-row:span 2;}
    ul:not(.grid) time {grid-column:2;}
  }
</style>
