<script lang="ts">
  import type { MenuItem } from './state.svelte';
  import Icon from './Icon.svelte';
  import { check, chevronRight } from './icons';
  import Self from './Menu.svelte';

  let { items, x, y, onclose, depth = 0 }: { items: MenuItem[]; x: number; y: number; onclose: () => void; depth?: number } = $props();

  let el: HTMLDivElement | undefined = $state();
  let open = $state<number | null>(null);
  let subPos = $state({ x: 0, y: 0 });
  let pos = $state({ x: 0, y: 0 });
  let active = $state(-1);

  $effect(() => {
    // Keep the menu inside the window.
    if (!el) return;
    const r = el.getBoundingClientRect();
    let nx = x, ny = y;
    if (nx + r.width > window.innerWidth - 4) nx = Math.max(4, depth ? x - r.width - 200 : window.innerWidth - r.width - 4);
    if (ny + r.height > window.innerHeight - 4) ny = Math.max(4, window.innerHeight - r.height - 4);
    pos = { x: nx, y: ny };
  });

  function choose(it: MenuItem, i: number, e: MouseEvent | KeyboardEvent) {
    if (it.disabled || it.separator) return;
    if (it.submenu) {
      const t = (e.currentTarget as HTMLElement).getBoundingClientRect();
      subPos = { x: t.right - 2, y: t.top - 6 };
      open = i;
      return;
    }
    onclose();
    it.action?.();
  }

  function hover(it: MenuItem, i: number, e: MouseEvent) {
    active = i;
    if (it.submenu && !it.disabled) {
      const t = (e.currentTarget as HTMLElement).getBoundingClientRect();
      subPos = { x: t.right - 2, y: t.top - 6 };
      open = i;
    } else open = null;
  }

  function key(e: KeyboardEvent) {
    const enabled = items.map((it, i) => (!it.separator && !it.disabled ? i : -1)).filter((i) => i >= 0);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const cur = enabled.indexOf(active);
      const n = e.key === 'ArrowDown' ? enabled[(cur + 1) % enabled.length] : enabled[(cur - 1 + enabled.length) % enabled.length];
      active = n;
      (el?.querySelectorAll('[role="menuitem"]')[n] as HTMLElement | undefined)?.focus();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      onclose();
    }
  }

  $effect(() => {
    if (depth === 0) el?.focus();
  });
</script>

<div class="menu" bind:this={el} style="left:{pos.x}px;top:{pos.y}px" role="menu" tabindex="-1" onkeydown={key} data-depth={depth}>
  {#each items as it, i}
    {#if it.separator}
      <div class="sep" role="separator"></div>
    {:else}
      <button
        class="item"
        class:open={open === i}
        role="menuitem"
        disabled={it.disabled}
        onclick={(e) => choose(it, i, e)}
        onmouseenter={(e) => hover(it, i, e)}
      >
        <span class="tick">{#if it.checked}<Icon path={check} size={16} />{/if}</span>
        <span class="label">{it.label}</span>
        {#if it.shortcut}<span class="sc">{it.shortcut}</span>{/if}
        {#if it.submenu}<span class="arrow"><Icon path={chevronRight} size={16} /></span>{/if}
      </button>
    {/if}
  {/each}
</div>
{#if open !== null && items[open]?.submenu}
  <Self items={items[open].submenu ?? []} x={subPos.x} y={subPos.y} {onclose} depth={depth + 1} />
{/if}

<style>
  .menu {
    position: fixed;
    z-index: 1000;
    min-width: 220px;
    max-height: calc(100vh - 16px);
    overflow-y: auto;
    padding: var(--space-2) 0;
    background: var(--menu-bg);
    border-radius: var(--radius-sm);
    box-shadow: var(--shadow-2);
    outline: none;
  }
  .item {
    display: flex;
    align-items: center;
    width: 100%;
    gap: var(--space-3);
    min-height: 32px;
    padding: 0 var(--space-5) 0 var(--space-3);
    border: 0;
    background: none;
    font-size: var(--text-md);
    text-align: left;
    cursor: pointer;
    white-space: nowrap;
  }
  .item:hover:not(:disabled),
  .item:focus-visible,
  .item.open {
    background: var(--color-hover);
    outline: none;
  }
  .item:disabled {
    color: var(--color-text-muted);
    opacity: 0.6;
    cursor: default;
  }
  .tick {
    width: 18px;
    color: var(--color-primary);
  }
  .label {
    flex: 1;
  }
  .sc {
    color: var(--color-text-muted);
    font-size: var(--text-sm);
    margin-left: var(--space-6);
  }
  .arrow {
    color: var(--color-text-muted);
    margin-right: -8px;
  }
  .sep {
    height: 1px;
    margin: var(--space-2) 0;
    background: var(--color-border);
  }
</style>
