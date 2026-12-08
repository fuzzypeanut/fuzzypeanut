<script lang="ts">
  import Button from '../../design-system/src/Button.svelte'
  import Dialog from '../../design-system/src/Dialog.svelte'
  import Status from '../../design-system/src/Status.svelte'
  import type {Context} from './main'

  type Summary = {id:string; name:string; email:string; telephone:string; revision:number}
  const choices = [
    ['name','Display name'],['email','Primary email'],['telephone','Primary phone'],
    ['profile','Extended profile, notes and photo']
  ] as const
  let {context,book,onmerge}: {context:Context;book:string;onmerge:()=>Promise<void>} = $props()
  let open = $state(false)
  let busy = $state(false)
  let error = $state('')
  let pairs = $state<Summary[][]>([])
  let selected = $state<Summary[]>()
  let survivor = $state('')
  let choicesFromOther = $state<string[]>([])
  let key = ''
  const scope = () => book ? '?book='+encodeURIComponent(book) : ''
  const kept = $derived(selected?.find(item => item.id === survivor))
  const other = $derived(selected?.find(item => item.id !== survivor))

  async function task(operation:()=>Promise<void>) {
    busy=true
    error=''
    try { await operation() }
    catch (reason) {
      if (!context.signal.aborted) error = typeof reason === 'object' && reason && Reflect.get(reason,'status') === 412
        ? 'A contact changed. Run the duplicate check again.' : 'Contacts could not complete the duplicate review.'
    } finally { busy=false }
  }

  async function scan() {
    open=true
    selected=undefined
    pairs=[]
    const result = await context.request<{pairs:Summary[][]}>('/duplicates'+scope())
    pairs = result.pairs
  }

  function pick(pair:Summary[]) {
    selected=pair
    survivor=pair[0].id
    choicesFromOther=[]
    key=crypto.randomUUID()
  }

  async function merge() {
    if (!kept || !other) return
    await context.request('/merge'+scope(),{
      method:'POST',
      headers:{'Idempotency-Key':key},
      body:JSON.stringify({survivor:kept.id,survivorRevision:kept.revision,duplicate:other.id,
        duplicateRevision:other.revision,takeFromDuplicate:choicesFromOther})
    })
    open=false
    await onmerge()
  }
</script>

<Button onclick={() => void task(scan)} disabled={busy}>Find duplicates</Button>
<Dialog bind:open title="Review possible duplicates">
  {#if error}<Status kind="error">{error}</Status>{/if}
  {#if selected && kept && other}
    <div class="fp-form">
      <label>Contact to keep
        <select bind:value={survivor} onchange={() => {choicesFromOther=[]; key=crypto.randomUUID()}} disabled={busy}>
          {#each selected as item, index (item.id)}
            <option value={item.id}>{index+1}. {item.name}{item.email ? ' · '+item.email : ''}</option>
          {/each}
        </select>
      </label>
      <p>Both records match by name or email. Choose which fields to take from the other record. Groups and labels from both are kept. Extended profile details come from the record you choose.</p>
      <dl class="fp-facts">
        <dt>Other record</dt><dd>{other.name}</dd>
        {#if other.email}<dt>Primary email</dt><dd>{other.email}</dd>{/if}
        {#if other.telephone}<dt>Primary phone</dt><dd>{other.telephone}</dd>{/if}
      </dl>
      {#each choices as [code,label] (code)}
        <div><label><input type="checkbox" value={code} bind:group={choicesFromOther} disabled={busy} onchange={() => key=crypto.randomUUID()}> Take {label.toLowerCase()} from the other record</label></div>
      {/each}
      <div class="fp-actions">
        <Button onclick={() => selected=undefined} disabled={busy}>Back to matches</Button>
        <Button primary onclick={() => void task(merge)} disabled={busy}>Confirm merge</Button>
      </div>
    </div>
  {:else if busy}
    <Status kind="loading">Checking contacts…</Status>
  {:else if pairs.length}
    <ul>
      {#each pairs as pair}
        <li><Button onclick={() => pick(pair)}>{pair.map(contact => contact.name).join(' and ')}</Button></li>
      {/each}
    </ul>
  {:else if !error}
    <Status kind="empty">No matching names or primary email addresses.</Status>
  {/if}
</Dialog>
