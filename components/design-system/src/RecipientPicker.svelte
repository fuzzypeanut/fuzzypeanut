<script module lang="ts">
  export type ShareRecipient = {
    kind: 'account' | 'group'
    id: string
    displayName: string
    disambiguator?: string
  }

  export type RecipientPage = {items: ShareRecipient[]; nextCursor?: string}
</script>

<script lang="ts">
  import Button from './Button.svelte'

  let {search, onselect, disabled = false}: {
    search: (query: string, cursor: string | undefined, signal: AbortSignal) => Promise<RecipientPage>
    onselect: (recipient: ShareRecipient | undefined) => void
    disabled?: boolean
  } = $props()

  const inputId = $props.id()
  let input = $state<HTMLInputElement>()
  let query = $state('')
  let selection = $state<ShareRecipient>()
  let cursor = $state<string>()
  let result = $state<RecipientPage>()
  let loading = $state(false)
  let failed = $state(false)
  let retry = $state(0)
  let term = $derived(query.trim())
  let searchable = $derived(Array.from(term).length >= 2)

  $effect(() => {
    const value = term
    const next = cursor
    const lookup = search
    const attempt = retry
    result = undefined
    failed = false
    loading = false
    if (!searchable || selection || disabled) return
    loading = true
    const controller = new AbortController()
    const timer = setTimeout(async () => {
      try {
        const page = await lookup(value, next, controller.signal)
        if (!controller.signal.aborted) result = page
      } catch {
        if (!controller.signal.aborted) failed = true
      } finally {
        if (!controller.signal.aborted) loading = false
      }
    }, next || attempt ? 0 : 180)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  })

  function choose(recipient: ShareRecipient | undefined) {
    selection = recipient
    query = ''
    cursor = undefined
    retry = 0
    onselect(recipient)
    input?.focus()
  }

  function resetPage(value: string) {
    query = value
    cursor = undefined
    retry = 0
  }
</script>

<div class="fp-field recipient-picker">
  <label for={inputId}>Find a person or group</label>
  <input class="fp-input" id={inputId} bind:this={input} type="search" maxlength="128" value={query}
    {disabled} readonly={!!selection}
    oninput={event => resetPage(event.currentTarget.value)}
    onkeydown={event => {
      if (event.key !== 'Enter') return
      event.preventDefault()
      if (!loading && result?.items.length === 1) choose(result.items[0])
    }}>
  {#if selection}
    <p>{selection.displayName}{selection.disambiguator ? ' · ' + selection.disambiguator : ''} ({selection.kind === 'group' ? 'Group' : 'Person'})</p>
    <Button {disabled} onclick={() => choose(undefined)}>Change recipient</Button>
  {:else if !disabled}
    {#if !searchable}
      <p>Enter at least two characters.</p>
    {:else if loading}
      <p role="status">Searching…</p>
    {:else if failed}
      <p role="status">Recipients could not be loaded.</p>
      <Button onclick={() => { retry += 1; input?.focus() }}>Try again</Button>
    {:else if result}
      {#if result.items.length}
        <p role="status">{result.items.length} matching {result.items.length === 1 ? 'recipient' : 'recipients'} on this page.</p>
        <ul aria-label="Matching recipients">
          {#each result.items as recipient (recipient.kind + ':' + recipient.id)}
            <li><Button onclick={() => choose(recipient)}>{recipient.displayName}{recipient.disambiguator ? ' · ' + recipient.disambiguator : ''} ({recipient.kind === 'group' ? 'Group' : 'Person'})</Button></li>
          {/each}
        </ul>
        {#if result.nextCursor}
          <Button onclick={() => { cursor = result?.nextCursor; input?.focus() }}>Show more matches</Button>
        {/if}
      {:else}
        <p role="status">No matching recipients.</p>
      {/if}
      {#if cursor}
        <Button onclick={() => { cursor = undefined; input?.focus() }}>Back to first results</Button>
      {/if}
    {/if}
  {/if}
</div>

<style>
  .recipient-picker { gap:.4rem; }
  p { margin:0; color:var(--fp-color-muted); overflow-wrap:anywhere; }
  ul { list-style:none; display:grid; gap:.25rem; margin:0; padding:0; max-height:12rem; overflow:auto; }
</style>
