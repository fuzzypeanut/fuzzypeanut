<script lang="ts">
  // The page of components.mjs.
  import Dialog from '../src/Dialog.svelte'
  import TagPicker from '../src/TagPicker.svelte'

  let open = $state(false)
  let opened = $state('')
  let shown = $state(true)
  let values = $state<string[]>([])
  let saved = $state('')
  let picker = $state<TagPicker>()
  let filter = $state<TagPicker>()
  let filtered = $state<string[]>([])

  const names = ['Choir', 'Family friends', 'Priority', 'Volunteers', 'Volunteers of 2026']
  async function suggest(query: string) {
    await new Promise(resolve => setTimeout(resolve, 60))
    if (query === 'broken') throw new Error('Search failed')
    return names.filter(name => name.toLowerCase().includes(query.toLowerCase()))
  }
  async function save(field: TagPicker | undefined, taken: () => string[]) {
    saved = ''
    saved = await field!.takeOpenText() ? 'Saved: ' + taken().join(' | ') : 'Stopped'
  }
</script>

{#each ['First', 'Second'] as name}
  <button onclick={() => { opened = name; open = true }}>{name}</button>
{/each}
<button onclick={() => shown = false}>Hide</button>
{#if shown}<Dialog bind:open title={opened}><input aria-label="Text"><button onclick={() => shown = false}>Leave</button></Dialog>{/if}

<form onsubmit={event => { event.preventDefault(); void save(picker, () => values) }}>
  <TagPicker bind:this={picker} label="Labels" {values} onchange={value => values = value} {suggest} create maximum={3} />
  <label>Notes <input></label>
  <button>Save</button>
</form>
<button onclick={() => save(filter, () => filtered)}>Check filter</button>
<TagPicker bind:this={filter} label="Filters" values={filtered} onchange={value => filtered = value} {suggest} />
<output>{saved}</output>
