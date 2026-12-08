<script lang="ts">
  import { ed } from '../editor/store.svelte';
  import MenuList from './MenuList.svelte';

  let menuEl = $state<HTMLDivElement>();
  let pos = $state({ x: 0, y: 0 });

  $effect(() => {
    const m = ed.menu;
    if (!m) return;
    pos = { x: m.x, y: m.y };
    queueMicrotask(() => {
      if (!menuEl) return;
      const r = menuEl.getBoundingClientRect();
      pos = {
        x: Math.max(4, Math.min(m.x, window.innerWidth - r.width - 4)),
        y: Math.max(4, Math.min(m.y, window.innerHeight - r.height - 4)),
      };
      menuEl.querySelector<HTMLButtonElement>('button:not([disabled])')?.focus({ preventScroll: true });
    });
    const away = (e: PointerEvent) => {
      if (!(e.target as HTMLElement).closest('.ctx-host, .sub')) ed.menu = null;
    };
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && (ed.menu = null);
    setTimeout(() => window.addEventListener('pointerdown', away, true));
    window.addEventListener('keydown', esc);
    window.addEventListener('blur', close);
    return () => {
      window.removeEventListener('pointerdown', away, true);
      window.removeEventListener('keydown', esc);
      window.removeEventListener('blur', close);
    };
  });
  const close = () => (ed.menu = null);
</script>

{#if ed.menu}
  <div class="ctx-host" bind:this={menuEl} style="left:{pos.x}px;top:{pos.y}px" data-testid="context-menu" role="presentation" oncontextmenu={(e) => e.preventDefault()}>
    <MenuList items={ed.menu.items} onclose={close} />
  </div>
{/if}

<div class="toasts" aria-live="polite">
  {#each ed.toasts as t (t.id)}
    <div class="toast" class:error={t.kind === 'error'} role={t.kind === 'error' ? 'alert' : 'status'} data-testid="toast">{t.text}</div>
  {/each}
</div>

<style>
  .ctx-host {
    position: fixed;
    z-index: 900;
  }
  .toasts {
    position: fixed;
    left: 50%;
    bottom: 24px;
    transform: translateX(-50%);
    display: flex;
    flex-direction: column;
    gap: 8px;
    align-items: center;
    z-index: 1100;
    pointer-events: none;
  }
  .toast {
    background: #323232;
    color: #fff;
    padding: 10px 16px;
    border-radius: var(--radius-sm);
    font-size: var(--fs-md);
    box-shadow: var(--shadow-2);
    max-width: 560px;
  }
  .toast.error {
    background: #a50e0e;
  }
</style>
