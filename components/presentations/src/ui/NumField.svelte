<script lang="ts">
  /** Numeric input that commits on Enter, blur or arrow keys (Shift: ×10). Shows blank for mixed values. */
  let {
    value,
    label,
    unit = '',
    step = 1,
    min = -Infinity,
    max = Infinity,
    digits = 1,
    testId = '',
    disabled = false,
    oncommit,
  }: {
    value: number | null;
    label: string;
    unit?: string;
    step?: number;
    min?: number;
    max?: number;
    digits?: number;
    testId?: string;
    disabled?: boolean;
    oncommit: (v: number) => void;
  } = $props();

  let text = $state('');
  let focused = $state(false);
  const fmt = (v: number | null) => (v === null || !Number.isFinite(v) ? '' : String(Math.round(v * 10 ** digits) / 10 ** digits));
  $effect(() => {
    const v = fmt(value);
    if (!focused) text = v;
  });

  function commit() {
    const v = parseFloat(text);
    if (!Number.isFinite(v)) {
      text = fmt(value);
      return;
    }
    const c = Math.max(min, Math.min(max, v));
    if (value === null || Math.abs(c - value) > 1e-9) oncommit(c);
    text = fmt(c);
  }

  function onkey(e: KeyboardEvent) {
    if (e.key === 'Enter') {
      commit();
      (e.target as HTMLInputElement).select();
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      const base = parseFloat(text);
      const v = (Number.isFinite(base) ? base : value ?? 0) + (e.key === 'ArrowUp' ? 1 : -1) * step * (e.shiftKey ? 10 : 1);
      text = fmt(Math.max(min, Math.min(max, v)));
      commit();
    } else if (e.key === 'Escape') {
      text = fmt(value);
      (e.target as HTMLInputElement).blur();
    }
    e.stopPropagation();
  }
</script>

<label class="num">
  <span class="lbl">{label}</span>
  <span class="box">
    <input
      class="input"
      type="text"
      inputmode="decimal"
      bind:value={text}
      {disabled}
      data-testid={testId || undefined}
      onfocus={(e) => {
        focused = true;
        (e.target as HTMLInputElement).select();
      }}
      onblur={() => {
        focused = false;
        commit();
      }}
      onkeydown={onkey}
    />
    {#if unit}<span class="unit">{unit}</span>{/if}
  </span>
</label>

<style>
  .num {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .lbl {
    font-size: var(--fs-xs);
    color: var(--c-text-2);
  }
  .box {
    position: relative;
    display: flex;
  }
  .box .input {
    width: 100%;
    padding-right: 26px;
  }
  .unit {
    position: absolute;
    right: 6px;
    top: 50%;
    transform: translateY(-50%);
    font-size: var(--fs-xs);
    color: var(--c-text-3);
    pointer-events: none;
  }
</style>
