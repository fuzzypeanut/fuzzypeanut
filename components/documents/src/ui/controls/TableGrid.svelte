<script lang="ts">
  let { onpick }: { onpick: (rows: number, cols: number) => void } = $props();
  let rows = $state(1);
  let cols = $state(1);
  const shownRows = $derived(Math.min(20, Math.max(5, rows + 1)));
  const shownCols = $derived(Math.min(20, Math.max(5, cols + 1)));

  function onkeydown(e: KeyboardEvent) {
    const k = e.key;
    if (k === 'ArrowRight') cols = Math.min(20, cols + 1);
    else if (k === 'ArrowLeft') cols = Math.max(1, cols - 1);
    else if (k === 'ArrowDown') rows = Math.min(20, rows + 1);
    else if (k === 'ArrowUp') rows = Math.max(1, rows - 1);
    else if (k === 'Enter') onpick(rows, cols);
    else return;
    e.preventDefault();
    e.stopPropagation();
  }
</script>

<div class="grid-wrap">
  <div
    class="grid"
    role="grid"
    tabindex="0"
    aria-label="Table size: {cols} columns by {rows} rows"
    style:grid-template-columns="repeat({shownCols}, 18px)"
    {onkeydown}
  >
    {#each Array(shownRows) as _, r (r)}
      {#each Array(shownCols) as _, c (c)}
        <button
          type="button"
          class="cell"
          class:on={r < rows && c < cols}
          aria-label="{c + 1} × {r + 1}"
          tabindex="-1"
          onmouseenter={() => {
            rows = r + 1;
            cols = c + 1;
          }}
          onclick={() => onpick(r + 1, c + 1)}
        ></button>
      {/each}
    {/each}
  </div>
  <div class="size">{cols} × {rows}</div>
</div>

<style>
  .grid-wrap {
    padding: 6px 12px 8px;
  }
  .grid {
    display: grid;
    gap: 3px;
    outline: none;
  }
  .cell {
    width: 18px;
    height: 18px;
    padding: 0;
    border: 1px solid var(--fp-border-strong);
    background: var(--fp-surface);
    border-radius: 2px;
  }
  .cell.on {
    background: var(--fp-accent-soft);
    border-color: var(--fp-accent);
  }
  .size {
    text-align: center;
    margin-top: 6px;
    font-size: var(--fp-text-sm);
    color: var(--fp-text-muted);
  }
</style>
