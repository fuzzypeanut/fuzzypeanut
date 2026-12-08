<script lang="ts">
  let { x, y, onpick, onclose, resetLabel = 'Reset' }: { x: number; y: number; onpick: (c: string | null) => void; onclose: () => void; resetLabel?: string } = $props();

  const rows = [
    ['#000000', '#434343', '#666666', '#999999', '#b7b7b7', '#cccccc', '#d9d9d9', '#efefef', '#f3f3f3', '#ffffff'],
    ['#980000', '#ff0000', '#ff9900', '#ffff00', '#00ff00', '#00ffff', '#4a86e8', '#0000ff', '#9900ff', '#ff00ff'],
    ['#e6b8af', '#f4cccc', '#fce5cd', '#fff2cc', '#d9ead3', '#d0e0e3', '#c9daf8', '#cfe2f3', '#d9d2e9', '#ead1dc'],
    ['#dd7e6b', '#ea9999', '#f9cb9c', '#ffe599', '#b6d7a8', '#a2c4c9', '#a4c2f4', '#9fc5e8', '#b4a7d6', '#d5a6bd'],
    ['#cc4125', '#e06666', '#f6b26b', '#ffd966', '#93c47d', '#76a5af', '#6d9eeb', '#6fa8dc', '#8e7cc3', '#c27ba0'],
    ['#a61c00', '#cc0000', '#e69138', '#f1c232', '#6aa84f', '#45818e', '#3c78d8', '#3d85c6', '#674ea7', '#a64d79'],
    ['#85200c', '#990000', '#b45f06', '#bf9000', '#38761d', '#134f5c', '#1155cc', '#0b5394', '#351c75', '#741b47'],
  ];
  let custom = $state('#1a73e8');
  let el: HTMLDivElement | undefined = $state();

  $effect(() => {
    const close = (e: PointerEvent) => {
      if (el && !el.contains(e.target as Node)) onclose();
    };
    const t = setTimeout(() => window.addEventListener('pointerdown', close), 0);
    return () => {
      clearTimeout(t);
      window.removeEventListener('pointerdown', close);
    };
  });
</script>

<div class="palette" bind:this={el} style="left:{x}px;top:{y}px" role="dialog" aria-label="Colour palette" data-testid="color-palette">
  <button class="reset" onclick={() => { onpick(null); onclose(); }}>{resetLabel}</button>
  {#each rows as row}
    <div class="row">
      {#each row as c}
        <button class="sw" style="background:{c}" title={c} aria-label={c} onclick={() => { onpick(c); onclose(); }}></button>
      {/each}
    </div>
  {/each}
  <div class="custom">
    <input type="color" bind:value={custom} aria-label="Custom colour" />
    <button class="btn" onclick={() => { onpick(custom); onclose(); }}>Custom</button>
  </div>
</div>

<style>
  .palette {
    position: fixed;
    z-index: 1000;
    padding: var(--space-3);
    background: var(--menu-bg);
    border-radius: var(--radius-sm);
    box-shadow: var(--shadow-2);
  }
  .reset {
    width: 100%;
    height: 28px;
    margin-bottom: var(--space-2);
    border: 0;
    border-radius: var(--radius-sm);
    background: none;
    text-align: left;
    cursor: pointer;
  }
  .reset:hover {
    background: var(--color-hover);
  }
  .row {
    display: flex;
    gap: 3px;
    margin-bottom: 3px;
  }
  .sw {
    width: 18px;
    height: 18px;
    border-radius: 50%;
    border: 1px solid rgba(0, 0, 0, 0.15);
    cursor: pointer;
    padding: 0;
  }
  .sw:hover {
    box-shadow: 0 0 0 2px var(--color-primary);
  }
  .custom {
    display: flex;
    gap: var(--space-3);
    align-items: center;
    margin-top: var(--space-2);
  }
  .custom input {
    width: 36px;
    height: 28px;
    border: 0;
    padding: 0;
    background: none;
  }
  .custom .btn {
    height: 28px;
    padding: 0 var(--space-4);
  }
</style>
