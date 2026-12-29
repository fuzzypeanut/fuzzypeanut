<script lang="ts" generics="Row">
  import type { Snippet } from 'svelte'
  // Give `key` for rows that have actions and can change while the page is open. Without it a changed list reuses the
  // elements by position, and a click that is under way acts on the row that took the place.
  let {caption, columns, rows, row, key}: {
    caption: string; columns: readonly string[]; rows: readonly Row[]; row: Snippet<[Row]>; key?: (item: Row) => string
  } = $props()
</script>

<div class="fp-table-wrap scroll">
  <table class="fp-table">
    <caption>{caption}</caption>
    <thead><tr>{#each columns as column (column)}<th scope="col">{column}</th>{/each}</tr></thead>
    <tbody>{#each rows as item, index (key ? key(item) : index)}<tr>{@render row(item)}</tr>{/each}</tbody>
  </table>
</div>

<style>
  .scroll { overflow:auto; border:1px solid var(--divider); border-radius:var(--radius); background:var(--surface); }
  caption { text-align:start; font-weight:650; padding:.65rem .85rem; border-bottom:1px solid var(--divider); }
  table { width:100%; border-collapse:collapse; background:var(--surface); }
  th, :global(.scroll tbody td), :global(.scroll tbody th) { padding:var(--row-pad) .85rem; border-bottom:1px solid var(--divider); text-align:start; overflow-wrap:anywhere; }
  thead { background:var(--sidebar); color:var(--muted); font-size:.8125rem; }
  tbody tr:last-child :global(td), tbody tr:last-child :global(th) { border-bottom:0; }
  tbody tr:hover { background:var(--hover); }
</style>
