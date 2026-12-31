<script lang="ts">
  import {tick} from 'svelte'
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
  // Enter was pressed before the search ended. It takes effect when the search ends.
  let entered = false
  let issue = $state('')
  let attempt = $state(0)
  const id = $props.id()
  const issueId = id + '-issue'

  $effect(() => {
    if (!open) return
    const term = query.trim()
    const lookup = suggest
    let active = true
    loading = true
    failed = false
    suggestions = []
    entered = false
    const timer = window.setTimeout(async () => {
      try {
        const result = await lookup(term)
        if (active) suggestions = result
      } catch {
        if (active) failed = true
      } finally {
        if (active) {
          loading = false
          // The member may have moved on meanwhile.
          if (entered && !failed) enter(false)
          entered = false
        }
      }
    }, 180)
    return () => { active = false; window.clearTimeout(timer) }
  })

  // A changed selection may have settled what the message says, such as the limit.
  $effect(() => {
    void values
    issue = ''
  })

  function add(value: string, focus = true) {
    if (values.includes(value) || values.length >= maximum) return
    onchange([...values, value])
    query = ''
    issue = ''
    if (focus) input?.focus()
  }

  const same = (one: string, other: string) => one.toLowerCase() === other.toLowerCase()

  // The value that a typed name stands for: the listed one, also in other capitals, or a new one if nothing matches.
  function meant(name: string, listed: string[]) {
    const equal = listed.filter(value => same(value, name))
    if (listed.includes(name)) return name
    if (equal.length === 1) return equal[0]
    return create && !name.includes(',') && !listed.some(value => !values.includes(value)) ? name : undefined
  }

  function enter(focus = true) {
    const name = query.trim()
    if (!name) return
    const matches = suggestions.filter(value => !values.includes(value))
    const value = meant(name, suggestions) ?? (matches.length === 1 ? matches[0] : undefined)
    if (value !== undefined) add(value, focus)
  }

  // A form calls this before it saves. Text left in the field is either taken over, or it stops the save: the answer
  // is false, and the field says why. Text that is only a part of listed names is never made a name of its own.
  export async function takeOpenText(): Promise<boolean> {
    const name = query.trim()
    issue = ''
    if (!name || values.some(value => same(value, name))) {
      query = ''
      return true
    }
    let reason = '', rest = ', or empty this field, then save again.'
    if (name.includes(',')) reason = 'A name cannot contain a comma. Add the names one by one'
    else if (values.length >= maximum) reason = `No more than ${maximum} can be selected. Remove one`
    else try {
      const value = meant(name, await suggest(name))
      // The field or the selection was changed during the search.
      if (query.trim() !== name || values.length >= maximum) return takeOpenText()
      if (value !== undefined) {
        if (!values.includes(value)) onchange([...values, value])
        query = ''
        return true
      }
      reason = create ? 'Other names contain this text. Choose one of them or “Create”' : 'There is no such name. Choose a listed one'
    } catch {
      reason = 'The names could not be checked. Save again to try once more, or empty this field first.'
      rest = ''
    }
    issue = `Not saved yet: “${name}” is not added to ${label}. ${reason}${rest}`
    attempt++
    open = true
    await tick()
    input?.focus()
    document.getElementById(issueId)?.scrollIntoView({block: 'nearest'})
    return false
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
          aria-invalid={issue ? 'true' : undefined} aria-describedby={issue ? issueId : undefined}
          oninput={() => issue = ''}
          onkeydown={event => {
            if (event.key === 'Enter') {
              event.preventDefault()
              if (loading) entered = true
              else if (!failed) enter()
            }
          }}>
        {#key attempt}{#if issue}<p id={issueId} class="issue" role="alert">{issue}</p>{/if}{/key}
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
  .issue { color:var(--text); overflow-wrap:anywhere; }
</style>
