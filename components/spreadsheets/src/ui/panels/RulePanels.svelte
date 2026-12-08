<script lang="ts">
  import type { App } from '../state.svelte';
  import type { CondFormat, CondRuleType, Validation } from '../../model/types';
  import { CONDITION_LABELS, operandCount } from '../../model/conditions';
  import { newId } from '../../model/workbook';
  import { parseA1 } from '../../model/a1';
  import { rectName, type Rect } from '../../engine/types';
  import { describeRule } from '../../model/rules';

  let { app, kind }: { app: App; kind: 'cf' | 'validation' } = $props();

  const rangesText = (rs: Rect[]) => rs.map(rectName).join(', ');
  function parseRanges(t: string): Rect[] | null {
    const parts = t.split(',').map((p) => p.trim()).filter(Boolean);
    const out: Rect[] = [];
    for (const p of parts) {
      const r = parseA1(p);
      if (!r) return null;
      const d = app.sheet.meta.dims;
      out.push({ ...r, r2: Math.min(r.r2, d.rows - 1), c2: Math.min(r.c2, d.cols - 1) });
    }
    return out.length ? out : null;
  }
  const selText = () => rangesText(app.sel.ranges.map((r) => ({ ...r, r2: Math.min(r.r2, app.sheet.meta.dims.rows - 1), c2: Math.min(r.c2, app.sheet.meta.dims.cols - 1) })));

  // ------------------------------------------------------------ conditional formatting
  const cfList = $derived.by(() => {
    void app.version;
    return app.sheet.meta.condFormats;
  });
  let cfEdit = $state<(CondFormat & { rangeText: string }) | null>(null);
  let err = $state('');

  function newCf() {
    cfEdit = { id: newId('cf'), ranges: [], rangeText: selText(), type: 'gt', values: ['0', ''], style: { fill: '#b7e1cd' }, scale: { min: '#ffffff', mid: '', max: '#57bb8a' } };
    err = '';
  }
  function saveCf() {
    if (!cfEdit) return;
    const ranges = parseRanges(cfEdit.rangeText);
    if (!ranges) return (err = 'Enter a valid range, for example A1:B10.');
    const { rangeText: _rt, ...rest } = cfEdit;
    const rule: CondFormat = { ...rest, ranges, values: rest.values.slice(0, rest.type === 'formula' ? 1 : operandCount(rest.type)).map((v) => (rest.type === 'formula' ? v.replace(/^=/, '') : v)) };
    if (rule.type === 'colorScale' && rule.scale && !rule.scale.mid) delete rule.scale.mid;
    const list = cfList.some((c) => c.id === rule.id) ? cfList.map((c) => (c.id === rule.id ? rule : c)) : [...cfList, rule];
    app.setCondFormats(list);
    cfEdit = null;
  }

  // ------------------------------------------------------------ validation
  const vList = $derived.by(() => {
    void app.version;
    return app.sheet.meta.validations;
  });
  let vEdit = $state<(Validation & { rangeText: string; listText: string }) | null>(null);

  function newV() {
    vEdit = { id: newId('v'), ranges: [], rangeText: selText(), type: 'list', values: ['', ''], listText: 'Option 1, Option 2', strict: true, showDropdown: true, op: 'between', help: '' };
    err = '';
  }
  function editV(v: Validation) {
    vEdit = { ...structuredClone($state.snapshot(v) as Validation), rangeText: rangesText(v.ranges), listText: v.type === 'list' ? v.values.join(', ') : '', values: [...v.values, '', ''].slice(0, Math.max(2, v.values.length)) };
    err = '';
  }
  function saveV() {
    if (!vEdit) return;
    const ranges = parseRanges(vEdit.rangeText);
    if (!ranges) return (err = 'Enter a valid range, for example A1:B10.');
    const { rangeText: _r, listText, ...rest } = vEdit;
    let values = rest.values;
    if (rest.type === 'list') values = listText.split(',').map((x) => x.trim()).filter(Boolean);
    if (rest.type === 'list' && !values.length) return (err = 'Enter at least one item.');
    if (rest.type === 'listRange' && !values[0]) return (err = 'Enter the range that holds the items.');
    if (rest.type === 'formula') values = [values[0].replace(/^=/, '')];
    const rule: Validation = { ...rest, ranges, values };
    const others = vList.filter((x) => x.id !== rule.id);
    app.setValidations([...others, rule]);
    vEdit = null;
  }

  const CF_TYPES: CondRuleType[] = ['gt', 'gte', 'lt', 'lte', 'eq', 'neq', 'between', 'notBetween', 'textContains', 'textNotContains', 'textStarts', 'textEnds', 'empty', 'notEmpty', 'formula', 'colorScale'];
</script>

{#if kind === 'cf'}
  {#if cfEdit}
    <div class="form">
      <label class="field">Apply to range<input bind:value={cfEdit.rangeText} data-testid="cf-range" /></label>
      <label class="field">Format cells if…
        <select bind:value={cfEdit.type} data-testid="cf-type">
          {#each CF_TYPES as t}<option value={t}>{CONDITION_LABELS[t]}</option>{/each}
        </select>
      </label>
      {#if cfEdit.type === 'formula'}
        <label class="field">Formula (relative to the first cell of the range)<input bind:value={cfEdit.values[0]} placeholder="=$C2>100" /></label>
      {:else if cfEdit.type === 'colorScale' && cfEdit.scale}
        <div class="row3">
          <label class="field">Min<input type="color" bind:value={cfEdit.scale.min} /></label>
          <label class="field">Mid (optional)<input type="color" value={cfEdit.scale.mid || '#ffffff'} oninput={(e) => cfEdit && cfEdit.scale && (cfEdit.scale.mid = (e.currentTarget as HTMLInputElement).value)} /></label>
          <label class="field">Max<input type="color" bind:value={cfEdit.scale.max} /></label>
        </div>
        {#if cfEdit.scale.mid}<button class="link" onclick={() => cfEdit && cfEdit.scale && (cfEdit.scale.mid = '')}>Remove midpoint</button>{/if}
      {:else}
        {#each Array(operandCount(cfEdit.type)) as _, i}
          <label class="field">{i === 0 ? 'Value' : 'and'}<input bind:value={cfEdit.values[i]} data-testid="cf-value-{i}" /></label>
        {/each}
      {/if}
      {#if cfEdit.type !== 'colorScale'}
        <div class="styles">
          <label class="check"><input type="checkbox" bind:checked={cfEdit.style.bold} /> Bold</label>
          <label class="check"><input type="checkbox" bind:checked={cfEdit.style.italic} /> Italic</label>
          <label class="check"><input type="checkbox" bind:checked={cfEdit.style.strike} /> Strike</label>
          <label class="check">Text <input type="color" value={cfEdit.style.color ?? '#000000'} oninput={(e) => cfEdit && (cfEdit.style.color = (e.currentTarget as HTMLInputElement).value)} /></label>
          <label class="check">Fill <input type="color" value={cfEdit.style.fill ?? '#ffffff'} oninput={(e) => cfEdit && (cfEdit.style.fill = (e.currentTarget as HTMLInputElement).value)} /></label>
        </div>
      {/if}
      {#if err}<div class="err">{err}</div>{/if}
      <div class="acts">
        <button class="btn" onclick={() => (cfEdit = null)}>Cancel</button>
        <button class="btn primary" onclick={saveCf} data-testid="cf-save">Done</button>
      </div>
    </div>
  {:else}
    <button class="btn add" onclick={newCf} disabled={app.readOnly} data-testid="cf-add">+ Add another rule</button>
    {#if !cfList.length}<p class="muted">No rules on this sheet.</p>{/if}
    {#each cfList as cf (cf.id)}
      <div class="rule">
        <span class="swatch" style="background:{cf.type === 'colorScale' ? `linear-gradient(90deg, ${cf.scale?.min}, ${cf.scale?.max})` : cf.style.fill ?? 'transparent'};color:{cf.style.color ?? 'inherit'};font-weight:{cf.style.bold ? 'bold' : 'normal'}">123</span>
        <button class="desc" onclick={() => (cfEdit = { ...structuredClone($state.snapshot(cf) as CondFormat), rangeText: rangesText(cf.ranges), values: [...cf.values, '', ''], scale: cf.scale ? { ...cf.scale, mid: cf.scale.mid ?? '' } : { min: '#ffffff', mid: '', max: '#57bb8a' } })}>
          <b>{CONDITION_LABELS[cf.type]} {cf.values.filter(Boolean).join(' and ')}</b>
          <span>{rangesText(cf.ranges)}</span>
        </button>
        <button class="del" aria-label="Delete rule" disabled={app.readOnly} onclick={() => app.setCondFormats(cfList.filter((c) => c.id !== cf.id))}>✕</button>
      </div>
    {/each}
  {/if}
{:else}
  {#if vEdit}
    <div class="form">
      <label class="field">Apply to range<input bind:value={vEdit.rangeText} data-testid="dv-range" /></label>
      <label class="field">Criteria
        <select bind:value={vEdit.type} data-testid="dv-type">
          <option value="list">Dropdown (list of items)</option>
          <option value="listRange">Dropdown (from a range)</option>
          <option value="number">Number</option>
          <option value="date">Date</option>
          <option value="textContains">Text contains</option>
          <option value="checkbox">Checkbox</option>
          <option value="formula">Custom formula is</option>
        </select>
      </label>
      {#if vEdit.type === 'list'}
        <label class="field">Items (comma separated)<input bind:value={vEdit.listText} data-testid="dv-items" /></label>
      {:else if vEdit.type === 'listRange'}
        <label class="field">Range with items<input bind:value={vEdit.values[0]} placeholder="Sheet1!A1:A10" /></label>
      {:else if vEdit.type === 'number' || vEdit.type === 'date'}
        <label class="field">Condition
          <select bind:value={vEdit.op}>
            <option value="between">between</option><option value="notBetween">not between</option><option value="gt">greater than</option>
            <option value="gte">greater than or equal to</option><option value="lt">less than</option><option value="lte">less than or equal to</option>
            <option value="eq">equal to</option><option value="neq">not equal to</option>
          </select>
        </label>
        <label class="field">Value{vEdit.type === 'date' ? ' (date)' : ''}<input bind:value={vEdit.values[0]} data-testid="dv-v0" /></label>
        {#if vEdit.op === 'between' || vEdit.op === 'notBetween'}<label class="field">and<input bind:value={vEdit.values[1]} /></label>{/if}
      {:else if vEdit.type === 'textContains'}
        <label class="field">Text<input bind:value={vEdit.values[0]} /></label>
      {:else if vEdit.type === 'formula'}
        <label class="field">Formula (relative to the first cell)<input bind:value={vEdit.values[0]} placeholder="=LEN(A1)<=10" /></label>
      {/if}
      {#if vEdit.type === 'list' || vEdit.type === 'listRange'}
        <label class="check"><input type="checkbox" bind:checked={vEdit.showDropdown} /> Show dropdown arrow in cells</label>
      {/if}
      <label class="field">If the data is invalid
        <select value={vEdit.strict ? 'reject' : 'warn'} onchange={(e) => vEdit && (vEdit.strict = (e.currentTarget as HTMLSelectElement).value === 'reject')}>
          <option value="warn">Show a warning</option>
          <option value="reject">Reject the input</option>
        </select>
      </label>
      <label class="field">Help text (optional)<input bind:value={vEdit.help} /></label>
      {#if err}<div class="err">{err}</div>{/if}
      <div class="acts">
        <button class="btn" onclick={() => (vEdit = null)}>Cancel</button>
        <button class="btn primary" onclick={saveV} data-testid="dv-save">Done</button>
      </div>
    </div>
  {:else}
    <button class="btn add" onclick={newV} disabled={app.readOnly} data-testid="dv-add">+ Add rule</button>
    {#if !vList.length}<p class="muted">No validation rules on this sheet.</p>{/if}
    {#each vList as v (v.id)}
      <div class="rule">
        <button class="desc" onclick={() => editV(v)}>
          <b>{describeRule(v)}</b>
          <span>{rangesText(v.ranges)} · {v.strict ? 'rejects invalid input' : 'warns on invalid input'}</span>
        </button>
        <button class="del" aria-label="Delete rule" disabled={app.readOnly} onclick={() => app.setValidations(vList.filter((x) => x.id !== v.id))}>✕</button>
      </div>
    {/each}
  {/if}
{/if}

<style>
  .form {
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
  }
  .row3 {
    display: flex;
    gap: var(--space-3);
  }
  .row3 input {
    padding: 0 2px;
    width: 64px;
  }
  .styles {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-4);
  }
  .styles input[type='color'] {
    width: 32px;
    height: 24px;
    border: 0;
    padding: 0;
  }
  .acts {
    display: flex;
    justify-content: flex-end;
    gap: var(--space-3);
  }
  .add {
    align-self: flex-start;
  }
  .muted {
    color: var(--color-text-muted);
  }
  .rule {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-sm);
    padding: var(--space-2);
  }
  .swatch {
    width: 40px;
    height: 28px;
    display: grid;
    place-items: center;
    border: 1px solid var(--color-border);
    border-radius: var(--radius-sm);
    font-size: var(--text-sm);
    flex: none;
  }
  .desc {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 2px;
    border: 0;
    background: none;
    text-align: left;
    cursor: pointer;
    font-size: var(--text-sm);
    min-width: 0;
  }
  .desc span {
    color: var(--color-text-muted);
  }
  .del {
    border: 0;
    background: none;
    cursor: pointer;
    color: var(--color-text-muted);
  }
  .link {
    border: 0;
    background: none;
    color: var(--color-primary);
    cursor: pointer;
    align-self: flex-start;
    padding: 0;
  }
  .err {
    color: var(--color-danger);
    font-size: var(--text-sm);
  }
</style>
