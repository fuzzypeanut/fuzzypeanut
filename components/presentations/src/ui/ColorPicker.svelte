<script lang="ts">
  import { ed } from '../editor/store.svelte';
  import { resolveColor, shade } from '../model/util';
  import Popover from './Popover.svelte';
  import Icon from './Icon.svelte';

  let {
    value,
    icon = '',
    label,
    allowNone = true,
    onpick,
    testId = '',
    compact = false,
  }: {
    value: string | null | undefined;
    icon?: string;
    label: string;
    allowNone?: boolean;
    onpick: (c: string | null) => void;
    testId?: string;
    compact?: boolean;
  } = $props();

  let open = $state(false);
  const THEME_KEYS = ['dk1', 'lt1', 'dk2', 'lt2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6'] as const;
  const STANDARD = ['#000000', '#434343', '#666666', '#999999', '#b7b7b7', '#cccccc', '#d9d9d9', '#efefef', '#f3f3f3', '#ffffff',
    '#980000', '#ff0000', '#ff9900', '#ffff00', '#00ff00', '#00ffff', '#4a86e8', '#0000ff', '#9900ff', '#ff00ff'];
  const resolved = $derived(value ? resolveColor(value, ed.doc.theme) : 'transparent');
  let custom = $state('#1a73e8');

  function pick(c: string | null, close: () => void) {
    onpick(c);
    close();
  }
</script>

<Popover bind:open>
  {#snippet trigger(toggle)}
    <button
      class="icon-btn cp-trigger"
      class:compact
      title={label}
      aria-label={label}
      data-testid={testId}
      onmousedown={(e) => e.preventDefault()}
      onclick={toggle}
    >
      {#if icon}
        <span class="ic">
          <Icon name={icon} size={18} />
          <span class="bar" style="background:{resolved}"></span>
        </span>
      {:else}
        <span class="swatch" class:none={!value} style="background:{resolved}"></span>
      {/if}
      <Icon name="chevronDown" size={12} />
    </button>
  {/snippet}
  {#snippet children(close)}
    <div class="cp" role="dialog" aria-label={label}>
      {#if allowNone}
        <button class="none-btn" onmousedown={(e) => e.preventDefault()} onclick={() => pick(null, close)} data-testid="{testId}-none">
          <span class="swatch none"></span> Transparent
        </button>
      {/if}
      <div class="lbl">Theme</div>
      <div class="grid">
        {#each THEME_KEYS as k}
          <button
            class="sw"
            title={k}
            aria-label="Theme colour {k}"
            style="background:{ed.doc.theme.colors[k]}"
            class:sel={value === `theme:${k}`}
            onmousedown={(e) => e.preventDefault()}
            onclick={() => pick(`theme:${k}`, close)}
          ></button>
        {/each}
        {#each [0.6, 0.3, -0.25] as amt}
          {#each THEME_KEYS as k}
            {@const c = shade(ed.doc.theme.colors[k], amt)}
            <button class="sw" title={c} aria-label="Colour {c}" style="background:{c}" onmousedown={(e) => e.preventDefault()} onclick={() => pick(c, close)}></button>
          {/each}
        {/each}
      </div>
      <div class="lbl">Standard</div>
      <div class="grid">
        {#each STANDARD as c}
          <button class="sw" title={c} aria-label="Colour {c}" style="background:{c}" class:sel={value === c} onmousedown={(e) => e.preventDefault()} onclick={() => pick(c, close)} data-testid="swatch-{c.slice(1)}"></button>
        {/each}
      </div>
      <div class="lbl">Custom</div>
      <div class="row">
        <input type="color" bind:value={custom} aria-label="Custom colour" />
        <input class="input hex" bind:value={custom} aria-label="Hex colour" maxlength="7" />
        <button class="btn small" onmousedown={(e) => e.preventDefault()} onclick={() => /^#[0-9a-f]{6}$/i.test(custom) && pick(custom.toLowerCase(), close)}>Apply</button>
      </div>
    </div>
  {/snippet}
</Popover>

<style>
  .ic {
    position: relative;
    display: inline-flex;
    flex-direction: column;
    align-items: center;
  }
  .bar {
    width: 18px;
    height: 4px;
    margin-top: -2px;
    border: 1px solid var(--c-border);
    border-radius: 1px;
  }
  .swatch {
    width: 18px;
    height: 18px;
    border-radius: 3px;
    border: 1px solid var(--c-border-strong);
    display: inline-block;
  }
  .swatch.none {
    background: linear-gradient(135deg, transparent 45%, #d93025 45%, #d93025 55%, transparent 55%) !important;
  }
  .cp {
    width: 252px;
  }
  .none-btn {
    display: flex;
    align-items: center;
    gap: var(--sp-3);
    width: 100%;
    background: none;
    border: none;
    color: var(--c-text);
    padding: 4px;
    cursor: pointer;
    border-radius: var(--radius-sm);
    font: inherit;
  }
  .none-btn:hover {
    background: var(--c-hover);
  }
  .lbl {
    font-size: var(--fs-xs);
    color: var(--c-text-2);
    margin: var(--sp-3) 0 4px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(10, 20px);
    gap: 4px;
  }
  .sw {
    width: 20px;
    height: 20px;
    border-radius: 50%;
    border: 1px solid rgba(0, 0, 0, 0.15);
    cursor: pointer;
    padding: 0;
  }
  .sw:hover {
    transform: scale(1.15);
  }
  .sw.sel {
    outline: 2px solid var(--c-accent);
    outline-offset: 1px;
  }
  .hex {
    width: 90px;
  }
  input[type='color'] {
    width: 32px;
    height: 30px;
    padding: 0;
    border: 1px solid var(--c-border);
    border-radius: var(--radius-sm);
    background: none;
  }
</style>
