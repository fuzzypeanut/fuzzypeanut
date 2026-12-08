<script lang="ts">
  import type { MenuItem } from '../editor/store.svelte';
  import MenuList from './MenuList.svelte';
  import Icon from './Icon.svelte';

  let {
    icon = '',
    label,
    text = '',
    items,
    testId = '',
    width = '',
    disabled = false,
  }: { icon?: string; label: string; text?: string; items: () => MenuItem[]; testId?: string; width?: string; disabled?: boolean } = $props();

  let open = $state(false);
  let host: HTMLDivElement;
  let pos = $state({ x: 0, y: 0 });

  function toggle() {
    if (open) return (open = false);
    const r = host.getBoundingClientRect();
    pos = { x: Math.min(r.left, window.innerWidth - 240), y: r.bottom + 2 };
    open = true;
  }
</script>

<svelte:window onpointerdown={(e) => { if (open && !host.contains(e.target as Node) && !(e.target as HTMLElement).closest('.drop-pop')) open = false; }} />

<div class="drop" bind:this={host}>
  <button
    class="icon-btn"
    class:on={open}
    title={label}
    aria-label={label}
    aria-haspopup="menu"
    data-testid={testId}
    {disabled}
    style={width ? `width:${width};justify-content:space-between` : ''}
    onmousedown={(e) => e.preventDefault()}
    onclick={toggle}
  >
    {#if icon}<Icon name={icon} />{/if}
    {#if text}<span class="txt">{text}</span>{/if}
    <Icon name="chevronDown" size={12} />
  </button>
</div>
{#if open}
  <div class="drop-pop" style="left:{pos.x}px;top:{pos.y}px">
    <MenuList items={items()} onclose={() => (open = false)} />
  </div>
{/if}

<style>
  .drop {
    display: inline-flex;
  }
  .txt {
    font-size: var(--fs-md);
    color: var(--c-text);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    padding: 0 2px;
  }
  .drop-pop {
    position: fixed;
    z-index: 1000;
  }
</style>
