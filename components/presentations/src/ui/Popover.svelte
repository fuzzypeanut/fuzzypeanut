<script lang="ts">
  import type { Snippet } from 'svelte';

  let {
    open = $bindable(false),
    trigger,
    children,
    align = 'left',
  }: { open?: boolean; trigger: Snippet<[() => void]>; children: Snippet<[() => void]>; align?: 'left' | 'right' } = $props();

  let host: HTMLDivElement;
  let style = $state('');

  function toggle() {
    open = !open;
    if (open) {
      const r = host.getBoundingClientRect();
      const top = r.bottom + 4;
      style = align === 'right' ? `top:${top}px;right:${Math.max(4, window.innerWidth - r.right)}px` : `top:${top}px;left:${Math.min(r.left, window.innerWidth - 280)}px`;
    }
  }
  const close = () => (open = false);
</script>

<svelte:window
  onpointerdown={(e) => {
    if (open && !host.contains(e.target as Node) && !(e.target as HTMLElement).closest?.('.popover-body')) open = false;
  }}
  onkeydown={(e) => {
    if (open && e.key === 'Escape') {
      open = false;
      e.stopPropagation();
    }
  }}
/>

<div class="popover-host" bind:this={host}>
  {@render trigger(toggle)}
  {#if open}
    <div class="popover-body" {style}>
      {@render children(close)}
    </div>
  {/if}
</div>

<style>
  .popover-host {
    position: relative;
    display: inline-flex;
  }
  .popover-body {
    position: fixed;
    z-index: 1000;
    background: var(--c-surface);
    border: 1px solid var(--c-border);
    border-radius: var(--radius-md);
    box-shadow: var(--shadow-2);
    padding: var(--sp-3);
    color: var(--c-text);
  }
</style>
