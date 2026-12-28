<script lang="ts">
  import type {Declaration} from './setting-value'

  let {field, draft = $bindable(), disabled, bounds, rangeHelp}: {
    field:Declaration; draft:string; disabled:boolean; rangeHelp?:string; bounds?:{min:number|null; max:number|null}|null
  } = $props()
  const listHelp = $props.id()
</script>

<label>{field.title}
  {#if field.type === 'boolean'}
    <select value={draft} {disabled} onchange={e=>draft=e.currentTarget.value} required>
      <option value="" disabled>Choose a value</option>
      <option value="true">On</option><option value="false">Off</option>
    </select>
  {:else if field.type === 'choice'}
    <select value={draft} {disabled} onchange={e=>draft=e.currentTarget.value} required>
      <option value="" disabled>Choose a value</option>
      {#each field.choices ?? [] as choice}<option value={choice}>{choice}</option>{/each}
    </select>
  {:else if field.type === 'number'}
    <input type="number" aria-describedby={bounds ? rangeHelp : undefined} value={draft} min={bounds?.min ?? undefined} max={bounds?.max ?? undefined}
      step="any" {disabled} required oninput={e=>draft=e.currentTarget.value}>
  {:else if field.type === 'list'}
    <textarea rows="6" aria-describedby={listHelp} bind:value={draft} {disabled}></textarea>
  {:else}
    <textarea rows="2" bind:value={draft} {disabled}></textarea>
  {/if}
</label>
{#if field.type === 'list'}<p id={listHelp}>One entry per line, up to 10,000 entries.</p>{/if}
