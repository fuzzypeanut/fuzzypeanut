<script lang="ts">
  import type { Assist } from './assist';
  import { syntaxParts } from './assist';

  let { assist, index, x, y, onpick }: { assist: Assist; index: number; x: number; y: number; onpick: (name: string) => void } = $props();

  const hintParts = $derived(assist.hint ? syntaxParts(assist.hint.fn) : null);
  function argIndex(i: number, total: number, arg: number) {
    // Variadic "..." arguments keep the last real argument highlighted.
    return i === Math.min(arg, total - 1);
  }
</script>

<div class="assist" style="left:{x}px;top:{y}px" data-testid="formula-assist">
  {#if assist.suggestions.length}
    <ul role="listbox">
      {#each assist.suggestions as fn, i}
        <li role="option" aria-selected={i === index} class:sel={i === index}>
          <button onmousedown={(e) => { e.preventDefault(); onpick(fn.name); }}>
            <b>{fn.name}</b>
            <span>{fn.description}</span>
          </button>
        </li>
      {/each}
    </ul>
  {:else if assist.hint && hintParts}
    <div class="hint">
      <div class="sig">
        {hintParts.name}(<!--
        -->{#each hintParts.args as a, i}{#if i > 0}, {/if}<span class:cur={argIndex(i, hintParts.args.length, assist.hint.arg)}>{a}</span>{/each})
      </div>
      <div class="desc">{assist.hint.fn.description}</div>
    </div>
  {/if}
</div>

<style>
  .assist {
    position: fixed;
    z-index: 900;
    max-width: 420px;
    background: var(--menu-bg);
    border-radius: var(--radius-sm);
    box-shadow: var(--shadow-2);
    font-size: var(--text-sm);
    overflow: hidden;
  }
  ul {
    list-style: none;
    margin: 0;
    padding: var(--space-1) 0;
  }
  li button {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    width: 100%;
    border: 0;
    background: none;
    padding: var(--space-2) var(--space-4);
    cursor: pointer;
    text-align: left;
  }
  li.sel button,
  li button:hover {
    background: var(--color-active);
  }
  li span {
    color: var(--color-text-muted);
    font-size: var(--text-xs);
  }
  .hint {
    padding: var(--space-3) var(--space-4);
  }
  .sig {
    font-family: var(--font-mono);
    font-size: var(--text-sm);
  }
  .cur {
    font-weight: bold;
    background: var(--color-active);
    border-radius: 2px;
  }
  .desc {
    margin-top: var(--space-1);
    color: var(--color-text-muted);
  }
</style>
