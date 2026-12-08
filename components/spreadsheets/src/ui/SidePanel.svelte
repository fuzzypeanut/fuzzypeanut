<script lang="ts">
  import type { App } from './state.svelte';
  import Icon from './Icon.svelte';
  import { close } from './icons';
  import RulePanels from './panels/RulePanels.svelte';
  import ChartPanel from './panels/ChartPanel.svelte';
  import OtherPanels from './panels/OtherPanels.svelte';
  import Discussions from './panels/Discussions.svelte';

  let { app }: { app: App } = $props();
  const TITLES = { cf: 'Conditional format rules', validation: 'Data validation rules', chart: 'Chart editor', comments: 'Comments', history: 'Version history', names: 'Named ranges' } as const;
</script>

{#if app.panel}
  <aside class="panel" aria-label={TITLES[app.panel]} data-testid="side-panel">
    <div class="head">
      <h2>{TITLES[app.panel]}</h2>
      <button class="x" aria-label="Close panel" onclick={() => { app.panel = null; app.commentDraft = null; app.focusGrid(); }}><Icon path={close} size={20} /></button>
    </div>
    <div class="body">
      {#if app.panel === 'cf' || app.panel === 'validation'}
        {#key app.sheetId + app.panel}<RulePanels {app} kind={app.panel} />{/key}
      {:else if app.panel === 'comments' && app.services.discussions}
        {#key app.sheetId}<Discussions {app} service={app.services.discussions} />{/key}
      {:else if app.panel === 'chart'}
        <ChartPanel {app} />
      {:else}
        <OtherPanels {app} kind={app.panel} />
      {/if}
    </div>
  </aside>
{/if}

<style>
  .panel {
    width: 320px;
    flex: none;
    display: flex;
    flex-direction: column;
    border-left: 1px solid var(--color-border);
    background: var(--color-bg);
    min-height: 0;
  }
  .head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: var(--space-4) var(--space-5);
    border-bottom: 1px solid var(--color-border);
  }
  h2 {
    margin: 0;
    font-size: var(--text-lg);
    font-weight: normal;
  }
  .x {
    border: 0;
    background: none;
    cursor: pointer;
    color: var(--color-text-muted);
    width: 32px;
    height: 32px;
    border-radius: 50%;
    display: grid;
    place-items: center;
  }
  .x:hover {
    background: var(--color-hover);
  }
  .body {
    flex: 1;
    overflow: auto;
    padding: var(--space-5);
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
  }
  @media (max-width: 700px) {
    .panel {
      position: fixed;
      inset: 0;
      width: auto;
      z-index: 800;
    }
  }
</style>
