<script lang="ts">
  import MenuList from './controls/MenuList.svelte';
  import { MENUS } from '../commands/menus';
  import type { AppState } from '../state/app.svelte';

  let { app }: { app: AppState } = $props();
  let open = $state(-1);
  let pos = $state({ x: 0, y: 0 });
  let bar: HTMLElement | undefined = $state();
  let viaKeyboard = $state(false);

  function show(i: number, keyboard = false) {
    const btn = bar?.querySelectorAll<HTMLElement>('.mb-btn')[i];
    if (!btn) return;
    const r = btn.getBoundingClientRect();
    pos = { x: r.left, y: r.bottom + 2 };
    open = i;
    viaKeyboard = keyboard;
  }

  function close() {
    open = -1;
  }
</script>

<nav class="mb" aria-label="Menu bar" bind:this={bar}>
  {#each MENUS as m, i (m.label)}
    <button
      type="button"
      class="mb-btn"
      class:is-open={open === i}
      aria-haspopup="menu"
      aria-expanded={open === i}
      onmousedown={(e) => {
        e.preventDefault();
        if (open === i) close();
        else show(i);
      }}
      onkeydown={(e) => {
        if (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowDown') {
          e.preventDefault();
          show(i, true);
        }
      }}
      onmouseenter={() => open >= 0 && open !== i && show(i)}>{m.label}</button
    >
  {/each}
</nav>

{#if open >= 0}
  {#key open}
    <MenuList
      items={MENUS[open].items}
      {app}
      x={pos.x}
      y={pos.y}
      label={MENUS[open].label}
      autofocus={true}
      ignore={bar}
      onclose={() => {
        const wasKeyboard = viaKeyboard;
        close();
        if (!wasKeyboard) return;
      }}
      onsibling={(d) => show((open + d + MENUS.length) % MENUS.length, true)}
    />
  {/key}
{/if}

<style>
  .mb {
    display: flex;
    align-items: center;
    gap: 0;
    margin-left: -6px;
    overflow-x: auto;
    scrollbar-width: none;
  }
  .mb-btn {
    border: none;
    background: none;
    padding: 2px 7px;
    height: 24px;
    border-radius: var(--fp-radius-sm);
    font-size: var(--fp-text-md);
    color: var(--fp-text);
    white-space: nowrap;
  }
  .mb-btn:hover,
  .mb-btn.is-open {
    background: var(--fp-hover);
  }
</style>
