<script lang="ts">
  interface Props {
    value: string | null | undefined;
    onpick: (color: string | null) => void;
    resetLabel?: string;
  }
  let { value, onpick, resetLabel = 'Reset' }: Props = $props();

  const grays = ['#000000', '#434343', '#666666', '#999999', '#b7b7b7', '#cccccc', '#d9d9d9', '#efefef', '#f3f3f3', '#ffffff'];
  const hues = [0, 25, 48, 120, 175, 205, 222, 265, 300, 335];
  const hsl = (h: number, s: number, l: number) => {
    s /= 100;
    l /= 100;
    const k = (n: number) => (n + h / 30) % 12;
    const a = s * Math.min(l, 1 - l);
    const f = (n: number) => Math.round(255 * (l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)))));
    return '#' + [f(0), f(8), f(4)].map((v) => v.toString(16).padStart(2, '0')).join('');
  };
  const rows = [
    hues.map((h) => hsl(h, 90, 50)),
    hues.map((h) => hsl(h, 70, 88)),
    hues.map((h) => hsl(h, 65, 78)),
    hues.map((h) => hsl(h, 60, 66)),
    hues.map((h) => hsl(h, 55, 42)),
    hues.map((h) => hsl(h, 60, 30)),
    hues.map((h) => hsl(h, 65, 20)),
  ];
  const current = $derived((value ?? '').toLowerCase());
  let custom = $state('#1a73e8');
</script>

<div class="picker">
  <button type="button" class="reset" onclick={() => onpick(null)}>{resetLabel}</button>
  <div class="row">
    {#each grays as c (c)}
      <button type="button" class="sw" class:on={current === c} style:background={c} title={c} aria-label={c} onclick={() => onpick(c)}></button>
    {/each}
  </div>
  <div class="gap"></div>
  {#each rows as row, i (i)}
    <div class="row">
      {#each row as c (c)}
        <button type="button" class="sw" class:on={current === c} style:background={c} title={c} aria-label={c} onclick={() => onpick(c)}></button>
      {/each}
    </div>
  {/each}
  <label class="custom">
    <span>Custom</span>
    <input type="color" bind:value={custom} onchange={() => onpick(custom)} aria-label="Custom colour" />
  </label>
</div>

<style>
  .picker {
    display: grid;
    gap: 3px;
    width: 236px;
  }
  .row {
    display: grid;
    grid-template-columns: repeat(10, 20px);
    gap: 3px;
  }
  .gap {
    height: 6px;
  }
  .sw {
    width: 20px;
    height: 20px;
    border-radius: 50%;
    border: 1px solid rgba(0, 0, 0, 0.12);
    padding: 0;
  }
  .sw:hover {
    transform: scale(1.12);
    box-shadow: var(--fp-shadow-1);
  }
  .sw.on {
    outline: 2px solid var(--fp-accent);
    outline-offset: 1px;
  }
  .reset {
    border: none;
    background: none;
    text-align: left;
    padding: 6px 4px;
    border-radius: 4px;
    margin-bottom: 4px;
  }
  .reset:hover {
    background: var(--fp-hover);
  }
  .custom {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-top: 8px;
    font-size: var(--fp-text-sm);
    color: var(--fp-text-muted);
  }
  .custom input {
    width: 40px;
    height: 24px;
    border: none;
    padding: 0;
    background: none;
  }
</style>
