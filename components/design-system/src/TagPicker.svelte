<script lang="ts">
  import Button from './Button.svelte'

  let {label, values, onchange, suggest, create = false, maximum = 20}: {
    label: string
    values: string[]
    onchange: (values: string[]) => void
    suggest: (query: string) => Promise<string[]>
    create?: boolean
    maximum?: number
  } = $props()

  let open = $state(false)
  let query = $state('')
  let suggestions = $state<string[]>([])
  let loading = $state(false)
  let failed = $state(false)
  let input = $state<HTMLInputElement>()
  const id = $props.id()

  $effect(() => {
    if (!open) return
    const term = query.trim()
    const lookup = suggest
    let active = true
    loading = true
    failed = false
    suggestions = []
    const timer = window.setTimeout(async () => {
      try {
        const result = await lookup(term)
        if (active) suggestions = result
      } catch {
        if (active) failed = true
      } finally {
        if (active) loading = false
      }
    }, 180)
    return () => { active = false; window.clearTimeout(timer) }
  })

  function add(value: string) {
    if (values.includes(value) || values.length >= maximum) return
    onchange([...values, value])
    query = ''
    input?.focus()
  }
</script>

<div class="picker">
  {#if values.length}
    <ul aria-label={label + ' selected'} class="chips">
      {#each values as value (value)}
        <li><button type="button" aria-label={'Remove ' + value + ' from ' + label} onclick={() => onchange(values.filter(item => item !== value))}>{value} <span aria-hidden="true">×</span></button></li>
      {/each}
    </ul>
  {/if}
  <details bind:open>
    <summary>{label}</summary>
    {#if open}
      <div class="options">
        <label for={id}>Find {label.toLowerCase()}</label>
        <input id={id} bind:this={input} bind:value={query} type="search" maxlength="60"
          onkeydown={event => {
            if (event.key === 'Enter') {
              event.preventDefault()
              const matches = suggestions.filter(value => !values.includes(value))
              if (matches.length === 1) add(matches[0])
              else if (create && !loading && !failed && !matches.length && query.trim() && !query.includes(',')) add(query.trim())
            }
          }}>
        {#if loading}<p role="status">Searching…</p>
        {:else if failed}<p role="status">Values could not be loaded.</p>
        {:else}
          <ul class="choices">
            {#each suggestions.filter(value => !values.includes(value)) as value (value)}
              <li><Button onclick={() => add(value)} disabled={values.length >= maximum}>{value}</Button></li>
            {/each}
          </ul>
          {#if create && query.trim() && !query.includes(',') && !suggestions.includes(query.trim()) && !values.includes(query.trim())}
            <Button onclick={() => add(query.trim())} disabled={values.length >= maximum}>Create “{query.trim()}”</Button>
          {:else if !suggestions.some(value => !values.includes(value))}
            <p role="status">No matching values</p>
          {/if}
        {/if}
      </div>
    {/if}
  </details>
</div>

<style>
  .picker, .options { display:grid; gap:.4rem; min-width:0; }
  summary { cursor:pointer; padding:.4rem 0; font-weight:600; }
  ul { list-style:none; padding:0; margin:0; }
  .chips { display:flex; flex-wrap:wrap; gap:.3rem; }
  .chips button { color:var(--text); background:var(--selected); border:1px solid var(--line); border-radius:var(--radius); padding:.2rem .4rem; cursor:pointer; overflow-wrap:anywhere; }
  .chips span { margin-inline-start:.2rem; }
  .choices { display:grid; gap:.25rem; max-height:10rem; overflow:auto; }
  .options { padding-block-end:.4rem; }
  p { margin:.15rem 0; color:var(--muted); }
</style>
