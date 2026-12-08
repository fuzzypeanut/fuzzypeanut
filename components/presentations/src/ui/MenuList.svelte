<script lang="ts">
  import type { MenuItem } from '../editor/store.svelte';
  import Icon from './Icon.svelte';
  import MenuList from './MenuList.svelte';

  let { items, onclose }: { items: MenuItem[]; onclose: () => void } = $props();
  let open = $state(-1);
  let root: HTMLDivElement;
  let subStyle = $state('');

  function activate(i: number, it: MenuItem, ev?: Event) {
    if (it.disabled || it.separator) return;
    if (it.submenu) {
      openSub(i, ev?.currentTarget as HTMLElement);
      return;
    }
    onclose();
    it.action?.();
  }

  function openSub(i: number, el: HTMLElement | null) {
    open = i;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const flip = r.right + 240 > window.innerWidth;
    const top = Math.max(8, Math.min(r.top - 6, window.innerHeight - 320));
    subStyle = `top:${top}px;${flip ? `right:${window.innerWidth - r.left}px` : `left:${r.right}px`}`;
  }

  function onKey(e: KeyboardEvent) {
    const buttons = [...root.querySelectorAll<HTMLButtonElement>(':scope > button:not([disabled])')];
    const idx = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      buttons[(idx + 1) % buttons.length]?.focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      buttons[(idx - 1 + buttons.length) % buttons.length]?.focus();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onclose();
    }
  }
</script>

<div class="menu" role="menu" tabindex="-1" bind:this={root} onkeydown={onKey}>
  {#each items as it, i}
    {#if it.separator}
      <div class="sep" role="separator"></div>
    {:else}
      <button
        role="menuitem"
        class="item"
        class:active={open === i}
        disabled={it.disabled}
        data-testid={it.testId}
        onmousedown={(e) => e.preventDefault()}
        onclick={(e) => activate(i, it, e)}
        onmouseenter={(e) => (it.submenu ? openSub(i, e.currentTarget) : (open = -1))}
      >
        <span class="check">{#if it.checked}<Icon name="check" size={16} />{/if}</span>
        <span class="label">{it.label}</span>
        {#if it.shortcut}<span class="kbd">{it.shortcut}</span>{/if}
        {#if it.submenu}<Icon name="chevronRight" size={16} />{/if}
      </button>
      {#if it.submenu && open === i}
        <div class="sub" style={subStyle}>
          <MenuList items={it.submenu} {onclose} />
        </div>
      {/if}
    {/if}
  {/each}
</div>

<style>
  .menu {
    position: relative;
    min-width: 220px;
    max-height: calc(100vh - 80px);
    overflow-y: auto;
    padding: var(--sp-2) 0;
    background: var(--c-surface);
    border: 1px solid var(--c-border);
    border-radius: var(--radius-sm);
    box-shadow: var(--shadow-2);
    outline: none;
  }
  .item {
    display: flex;
    align-items: center;
    gap: var(--sp-3);
    width: 100%;
    padding: 5px var(--sp-5) 5px var(--sp-3);
    border: none;
    background: none;
    color: var(--c-text);
    font: inherit;
    font-size: var(--fs-md);
    text-align: left;
    cursor: pointer;
    white-space: nowrap;
  }
  .item:hover:not(:disabled),
  .item:focus-visible,
  .item.active {
    background: var(--c-hover);
    outline: none;
  }
  .item:disabled {
    color: var(--c-text-3);
    cursor: default;
  }
  .check {
    width: 16px;
    display: inline-flex;
  }
  .label {
    flex: 1;
  }
  .kbd {
    color: var(--c-text-2);
    font-size: var(--fs-sm);
    margin-left: var(--sp-6);
  }
  .sep {
    height: 1px;
    background: var(--c-border);
    margin: var(--sp-2) 0;
  }
  .sub {
    position: fixed;
    z-index: 2;
  }
</style>
