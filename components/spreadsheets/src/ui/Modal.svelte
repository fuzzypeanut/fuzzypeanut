<script lang="ts">
  import type { Snippet } from 'svelte';
  import Icon from './Icon.svelte';
  import { close } from './icons';

  let { title, onclose, children, actions, width = 480, modal = true }: { title: string; onclose: () => void; children: Snippet; actions?: Snippet; width?: number; modal?: boolean } = $props();
  let box: HTMLDivElement | undefined = $state();

  $effect(() => {
    const first = box?.querySelector<HTMLElement>('input, textarea, select, button.primary');
    first?.focus();
  });

  function key(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      e.stopPropagation();
      onclose();
    }
  }
</script>

{#if modal}<div class="scrim" role="presentation" onclick={onclose}></div>{/if}
<div class="dialog" class:floating={!modal} bind:this={box} style="width:min({width}px, calc(100vw - 24px))" role="dialog" aria-modal={modal} aria-label={title} tabindex="-1" onkeydown={key}>
  <div class="head">
    <h2>{title}</h2>
    <button class="x" aria-label="Close" onclick={onclose}><Icon path={close} size={20} /></button>
  </div>
  <div class="body">{@render children()}</div>
  {#if actions}<div class="actions">{@render actions()}</div>{/if}
</div>

<style>
  .scrim {
    position: fixed;
    inset: 0;
    z-index: 950;
    background: var(--scrim);
  }
  .dialog {
    position: fixed;
    z-index: 960;
    left: 50%;
    top: 12vh;
    transform: translateX(-50%);
    max-height: 76vh;
    display: flex;
    flex-direction: column;
    background: var(--color-bg);
    border-radius: var(--radius-md);
    box-shadow: var(--shadow-2);
    outline: none;
  }
  .dialog.floating {
    left: auto;
    right: 24px;
    top: 120px;
    transform: none;
  }
  .head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: var(--space-6) var(--space-6) var(--space-3);
  }
  h2 {
    margin: 0;
    font-size: var(--text-xl);
    font-weight: normal;
  }
  .x {
    border: 0;
    background: none;
    cursor: pointer;
    color: var(--color-text-muted);
    border-radius: 50%;
    width: 32px;
    height: 32px;
    display: grid;
    place-items: center;
  }
  .x:hover {
    background: var(--color-hover);
  }
  .body {
    padding: var(--space-3) var(--space-6);
    overflow: auto;
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
  }
  .actions {
    display: flex;
    justify-content: flex-end;
    gap: var(--space-3);
    padding: var(--space-5) var(--space-6) var(--space-6);
  }
</style>
