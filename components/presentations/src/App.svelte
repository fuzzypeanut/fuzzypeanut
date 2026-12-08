<script lang="ts">
  import { onMount } from 'svelte';
  import { ed } from './editor/store.svelte';
  import * as A from './editor/actions';
  import { installShortcuts } from './editor/shortcuts';
  import { adapters } from './adapters/local';
  import type { CollaborationSession } from './adapters/interfaces';
  import { SAMPLES } from './samples';
  import { createPresentation } from './model/defaults';
  import { uid } from './model/util';
  import type { Presentation } from './model/types';
  import MenuBar from './ui/MenuBar.svelte';
  import Toolbar from './ui/Toolbar.svelte';
  import SlidePanel from './ui/SlidePanel.svelte';
  import Canvas from './ui/Canvas.svelte';
  import PropertiesPanel from './ui/PropertiesPanel.svelte';
  import NotesPane from './ui/NotesPane.svelte';
  import Dialogs from './ui/Dialogs.svelte';
  import Overlays from './ui/Overlays.svelte';
  import PrintView from './ui/PrintView.svelte';
  import StatusBar from './ui/StatusBar.svelte';
  import Slideshow from './show/Slideshow.svelte';
  import PreviewOverlay from './show/PreviewOverlay.svelte';

  import ReviewPanel from './native/ReviewPanel.svelte';
  import type { LocalDraftJournal, RecoveredDraft } from './native/drafts';
  import type { HostedPresentations, Peer, Role } from './native/services';

  let { hostedId, service, audienceMode = false }: { hostedId?: string; service?: HostedPresentations; audienceMode?: boolean } = $props();
  let role = $state<Role>('viewer');
  let peers = $state<Peer[]>([]);
  let panel = $state<'sharing' | 'comments' | 'history' | null>(null);
  let syncTimer: ReturnType<typeof setTimeout> | undefined;
  let journal: LocalDraftJournal | undefined;
  let recovery = $state<RecoveredDraft | undefined>();
  let draftError = $state(false);
  let disconnected = $state(false);
  let restricted = $state(false);
  const writable = (role: Role) => role === 'owner' || role === 'editor';

  async function synchronize(id: string, client: HostedPresentations) {
    try {
      const update = await client.live(id, {slideId: ed.currentSlideId, objectIds: ed.selection.slice(0, 64)});
      if (!active) return;
      role = update.role;
      peers = update.peers;
      if (!writable(role) && !ed.readOnly) {
        A.cancelScheduledSave();
        journal?.confirmed();
        journal = undefined;
        recovery = undefined;
        ed.readOnly = true;
        const doc = await client.load(id);
        if (!active) return;
        ed.receive(doc);
        ed.history.clear();
        ed.saveState = 'saved';
        if (panel === 'sharing') panel = null;
      }
      if (!active) return;
      ed.readOnly = !writable(role);
      if (writable(role) && !journal) void prepareDraft(id, client);
      disconnected = false;
      const canRefresh = () => active && ed.saveState === 'saved' && !ed.editing;
      if (canRefresh()) {
        const doc = await client.refresh(id, update.revision, update.parts, update.reset, canRefresh);
        if (doc && canRefresh()) ed.receive(doc);
      }
    } catch (failure) {
      if (!active) return;
      const status = (failure as {status?: number})?.status;
      if (status === 401 || status === 403 || status === 404) {
        A.cancelScheduledSave();
        journal?.confirmed();
        journal = undefined;
        recovery = undefined;
        restricted = true;
        ed.readOnly = true;
        panel = null;
        disposeChanges?.();
        ed.presenting = null;
        ed.replaceDoc(createPresentation());
        ed.saveState = 'saved';
        return;
      }
      disconnected = true;
    }
    if (active) syncTimer = setTimeout(() => void synchronize(id, client), 1100);
  }

  async function prepareDraft(id: string, client: HostedPresentations) {
    const next = journal = client.draft(id, () => { if (active) draftError = true; });
    try {
      const found = await next.recovery();
      if (active && journal === next && !ed.readOnly) recovery = found;
    } catch { if (active) draftError = true; }
  }

  function applyDraft() {
    if (!recovery || !hostedId || !service || ed.readOnly || recovery.revision !== service.revision(hostedId)) return;
    ed.replaceDoc(recovery.content);
    void recovery.discard();
    recovery = undefined;
  }

  $effect(() => {
    if (hostedId && ed.saveState === 'saved') journal?.confirmed();
  });

  async function restore(revision: number) {
    if (!hostedId || !service || !await A.saveNow()) throw new Error('Save the current changes before restoring a revision.');
    const doc = await service.restore(hostedId, revision);
    if (active) {
      ed.receive(doc);
      ed.history.clear();
      ed.saveState = 'saved';
    }
  }
  const params = new URLSearchParams(location.search);
  const audience = $derived(hostedId ? audienceMode : params.get('mode') === 'audience');
  let disposeChanges: (() => void) | undefined;
  let active = true;
  let ready = $state(false);
  let audienceDoc = $state<Presentation | null>(null);
  let audienceError = $state('');

  /* ------------------------------------------------------------ theme */
  let systemDark = $state(typeof matchMedia !== 'undefined' && matchMedia('(prefers-color-scheme: dark)').matches);
  const appTheme = $derived(ed.ui.appTheme === 'system' ? (systemDark ? 'dark' : 'light') : ed.ui.appTheme);
  $effect(() => {
    if (!hostedId) document.documentElement.dataset.theme = appTheme;
  });

  /* ---------------------------------------------------- collaboration */
  let session: CollaborationSession | null = null;
  let sessionDoc = '';
  const me = { id: uid('user'), name: 'You', color: '#1a73e8' };
  function joinSession() {
    if (sessionDoc === ed.doc.id) return;
    session?.leave();
    sessionDoc = ed.doc.id;
    session = adapters().collaboration.join(ed.doc.id, me, {
      onRemoteChange: (c) => {
        ed.applyRemote(c.patches);
        A.scheduleSave();
      },
      onPresence: () => {},
    });
  }

  async function boot() {
    if (audience) {
      const id = hostedId ?? params.get('doc');
      const doc = id ? await adapters().persistence.load(id) : null;
      if (doc) audienceDoc = doc;
      else audienceError = 'The presentation could not be found in this browser.';
      ready = true;
      return;
    }
    if (hostedId && service) {
      const summary = await service.summary(hostedId);
      const doc = await service.load(hostedId);
      if (!active) return;
      if (!doc) throw new Error('Presentation unavailable.');
      ed.replaceDoc(doc);
      role = summary.role;
      ed.readOnly = !writable(role);
      ed.saveState = 'saved';
      disposeChanges = ed.onChange((_patches, snapshot) => {
        if (ed.readOnly) return;
        const revision = service.revision(hostedId);
        if (revision !== undefined) journal?.remember(() => ({revision, content: snapshot}));
        A.scheduleSave();
      });
      ready = true;
      if (!ed.readOnly) void prepareDraft(hostedId, service);
      void synchronize(hostedId, service);
      return;
    }
    const sample = params.get('sample');
    const s = sample ? SAMPLES.find((x) => x.id === sample) : null;
    let doc: Presentation | null = null;
    if (s) doc = s.make();
    else {
      const last = localStorage.getItem('fp-last-doc');
      if (last) {
        try {
          doc = await adapters().persistence.load(last);
        } catch (e) {
          console.error(e);
        }
      }
      if (!doc) doc = SAMPLES.find((x) => x.id === 'welcome')!.make();
    }
    ed.replaceDoc(doc);
    if (params.get('readonly') === '1') ed.readOnly = true;
    await A.saveNow();
    disposeChanges = ed.onChange((patches) => {
      A.scheduleSave();
      if (patches.length === 1 && patches[0].path.length === 0) joinSession();
      else session?.publish(patches);
    });
    joinSession();
    ready = true;
    if (params.get('present') === '1') A.present('show', true);
  }

  onMount(() => {
    const mq = matchMedia('(prefers-color-scheme: dark)');
    const onMq = () => (systemDark = mq.matches);
    mq.addEventListener('change', onMq);
    const uninstall = audience ? () => {} : installShortcuts();
    const beforeUnload = (e: BeforeUnloadEvent) => {
      if (ed.saveState === 'unsaved' || ed.saveState === 'saving') {
        A.saveNow();
        e.preventDefault();
      }
    };
    window.addEventListener('beforeunload', beforeUnload);
    const hidden = () => document.visibilityState === 'hidden' && ed.saveState === 'unsaved' && A.saveNow();
    document.addEventListener('visibilitychange', hidden);
    void boot().catch(() => { if (active) audienceError = 'The presentation could not be opened.'; });
    if (!hostedId) {
    (globalThis as any).__fpReady = () => ready;
    // Test and automation hook (also handy from the console).
    (globalThis as any).__fpActions = A;
    }
    return () => {
      active = false;
      clearTimeout(syncTimer);
      if (hostedId) A.cancelScheduledSave();
      disposeChanges?.();
      mq.removeEventListener('change', onMq);
      uninstall();
      window.removeEventListener('beforeunload', beforeUnload);
      document.removeEventListener('visibilitychange', hidden);
      session?.leave();
    };
  });

  function endShow(lastSlideId?: string) {
    ed.presenting = null;
    if (lastSlideId && ed.doc.slides.some((s) => s.id === lastSlideId)) ed.goToSlide(lastSlideId);
  }
  const showStart = $derived.by(() => {
    if (!ed.presenting) return undefined;
    const rest = ed.doc.slides.slice(ed.presenting.index);
    return (rest.find((s) => !s.hidden) ?? ed.doc.slides.find((s) => !s.hidden))?.id;
  });
</script>

{#if audience}
  {#if audienceDoc}
    <Slideshow doc={audienceDoc} mode="show" follower onexit={() => window.close()} />
  {:else if ready}
    <div class="boot">{audienceError}</div>
  {/if}
{:else if restricted}
  <p role="alert">Access to this presentation has ended.</p>
  <button onclick={A.returnToLibrary}>Return to Presentations</button>
{:else if hostedId && !ready}
  <p role={audienceError ? 'alert' : 'status'}>{audienceError || 'Loading presentation…'}</p>
{:else}
  <div class="app-shell" class:hosted={!!hostedId} data-testid="app" data-ready={ready}>
    <MenuBar hosted={!!hostedId} />
    {#if recovery && hostedId && service}
      <div class="collaboration" role="status">
        {#if recovery.revision === service.revision(hostedId)}
          <span>Unsaved changes were recovered from this browser.</span>
          <button onclick={applyDraft}>Restore local draft</button>
        {:else}
          <span>The server has newer changes. Download your draft to review it separately.</span>
          <button onclick={() => {
            if (!recovery) return;
            const url = URL.createObjectURL(new Blob([JSON.stringify(recovery.content)], {type:'application/json'}));
            const link = document.createElement('a'); link.href = url; link.download = 'presentation-draft.fp-slides';
            link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
          }}>Download local draft</button>
        {/if}
        <button onclick={() => {void recovery?.discard(); recovery = undefined;}}>Discard local draft</button>
      </div>
    {/if}
    {#if draftError}<p role="status">Encrypted offline recovery is unavailable.</p>{/if}
    {#if hostedId && ed.saveState === 'error'}
      <div role="alert">Changes could not be saved. If the presentation changed elsewhere, download a recovery copy before reopening it.
        <button onclick={() => A.saveNow()}>Retry save</button><button onclick={A.recoverCopy}>Download recovery copy</button>
      </div>
    {/if}
    {#if hostedId && service}
      <div class="collaboration">
        {#if role === 'owner'}<button aria-pressed={panel === 'sharing'} onclick={() => panel = panel === 'sharing' ? null : 'sharing'}>Sharing</button>{/if}
        <button aria-pressed={panel === 'comments'} onclick={() => panel = panel === 'comments' ? null : 'comments'}>Comments</button>
        <button aria-pressed={panel === 'history'} onclick={() => panel = panel === 'history' ? null : 'history'}>Revision history</button>
        {#if disconnected}<span role="status">Reconnecting…</span>
        {:else if peers.length}<span>{peers.length} {peers.length === 1 ? 'collaborator' : 'collaborators'} active
          · {peers.filter(peer => peer.selection.slideId === ed.currentSlideId).length} on this slide
          · {peers.filter(peer => peer.selection.slideId === ed.currentSlideId).reduce((total, peer) => total + peer.selection.objectIds.length, 0)} selections</span>{/if}
        {#if ed.readOnly}<span>{role === 'commenter' ? 'Can comment' : 'View only'}</span>{/if}
      </div>
      {#if panel}<ReviewPanel {service} id={hostedId} {role} {panel} onrestore={restore} />{/if}
    {/if}
    <Toolbar />
    <main class="workspace" aria-label="Presentation editor">
      <SlidePanel />
      <div class="center">
        {#if ready}
          <Canvas {peers} />
        {/if}
        {#if ed.ui.notes && ed.mode === 'slides'}
          <NotesPane />
        {/if}
      </div>
      {#if ed.ui.panel}
        <PropertiesPanel />
      {/if}
    </main>
    <StatusBar />
    <Dialogs />
    <PreviewOverlay hosted={!!hostedId} />
    <Overlays />
  </div>
  {#if ed.presenting}
    <Slideshow doc={ed.doc} mode={ed.presenting.mode} startSlideId={showStart} onexit={endShow} />
  {/if}
  <PrintView />
{/if}

<style>
  .collaboration {display:flex; flex-wrap:wrap; align-items:center; gap:.5rem; padding:.35rem .75rem; border-block-end:1px solid var(--c-border);}
  .collaboration button {padding:.25rem .5rem; border:1px solid var(--c-border); border-radius:4px; color:inherit; background:var(--c-bg);}
  .collaboration button[aria-pressed=true] {border-color:var(--c-accent);}
  .app-shell {
    position: fixed;
    inset: 0;
    display: flex;
    flex-direction: column;
    background: var(--c-bg);
    color: var(--c-text);
    font-family: var(--font-ui);
    font-size: var(--fs-md);
  }
  .app-shell.hosted {
    position: relative;
    inset: auto;
    flex: 1;
    min-width: 0;
    min-height: 0;
    container-type: inline-size;
  }
  .workspace {
    min-width: 0;
    position: relative;
    flex: 1;
    display: flex;
    min-height: 0;
  }
  .center {
    flex: 1;
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
  }
  .boot {
    position: fixed;
    inset: 0;
    display: grid;
    place-items: center;
    background: #000;
    color: #bdc1c6;
    font-family: var(--font-ui);
  }
</style>
