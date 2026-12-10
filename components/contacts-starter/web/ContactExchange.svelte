<script lang="ts">
  import Button from '../../design-system/src/Button.svelte'
  import Dialog from '../../design-system/src/Dialog.svelte'
  import Status from '../../design-system/src/Status.svelte'
  import type {Context} from './main'

  type Format = 'csv'|'vcard'
  type Book = {id:string;name:string;owned:boolean;access:'private'|'view'|'edit';role:'owner'|'edit'|'view'}
  type Row = {name:string; email:string; telephone:string; existingSource:boolean; possibleDuplicate:boolean}
  type Preview = {count:number;confirmation:string;possibleDuplicates:string[];knownSources:number;rows:Row[]}
  const guides = {
    file: {label:'CSV or vCard file', help:''},
    icloud: {label:'iCloud vCard', help:'On iCloud.com Contacts, select the contacts you want, then choose Export vCard from the Share menu.'},
    iphone: {label:'iPhone vCard', help:'In Contacts, open Lists, touch and hold a list, then choose Export. Save the contact cards and move the file to this computer.'},
    android: {label:'Android vCard', help:'In Google Contacts on Android, choose Export to file, select the accounts you want, and copy the VCF file to this computer.'},
    google: {label:'Google Contacts file', help:'Use Export in Google Contacts. Choose vCard or Google CSV, then select the downloaded file here.'},
    outlook: {label:'Outlook or Microsoft 365 file', help:'In Outlook People, use Export contacts to save a CSV file. Select the name, email and telephone columns before previewing.'},
    carddav: {label:'CardDAV address book file', help:'Export a vCard from the address book in your existing CardDAV service or client. Select the exported file here.'},
  }
  const fields = [
    ['name','Display name'],['email','Primary email'],['telephone','Primary telephone'],
    ['given_name','Given name'],['family_name','Family name'],['organization','Organization'],
    ['title','Job title'],['notes','Notes'],['emails','Additional email addresses'],
    ['phones','Additional phone numbers'],['addresses','Postal addresses'],['groups','Groups'],['labels','Labels'],
  ] as const

  let {context, book, books, onimport}: {
    context:Context;book:string;books:Book[];onimport:(count:number,destination:string)=>Promise<void>
  } = $props()
  let open = $state(false)
  let busy = $state(false)
  let exporting = $state(false)
  let source = $state<keyof typeof guides>('file')
  let destination = $state('')
  let exportFormat = $state<Format>('csv')
  let importFormat = $state<Format>('csv')
  let input = $state('')
  let fileName = $state('')
  let key = ''
  let error = $state('')
  let columns = $state<string[]>([])
  let mapping = $state<Record<string,string>>({})
  let preview = $state<Preview>()
  let skipDuplicates = $state(true)
  const hasName = $derived(Boolean(mapping.name || mapping.given_name || mapping.family_name))
  let writable = $derived(books.filter(item => item.role !== 'view'))

  const scope = (format:Format, selected:string, after?:string) =>
    new URLSearchParams({format,...(selected?{book:selected}:{}),...(after?{after}:{})})

  function clearFile() {
    input = ''
    fileName = ''
    columns = []
    mapping = {}
    preview = undefined
  }
  function start() {
    clearFile()
    exporting = false
    destination = writable.some(item => item.id===book) ? book : ''
    source = 'file'
    error = ''
    open = true
  }
  $effect(() => { if (!open) clearFile() })

  async function task(operation:()=>Promise<void>, message:string) {
    if (busy) return
    busy = true
    error = ''
    try { await operation() }
    catch { if (!context.signal.aborted) error = message }
    finally { busy = false }
  }
  async function choose(event:Event) {
    const element = event.currentTarget as HTMLInputElement
    const file = element.files?.[0]
    element.value = ''
    clearFile()
    if (!file) return
    if (file.size > 512*1024) {
      error = 'Choose a file under 512 KB with up to 100 contacts.'
      return
    }
    importFormat = file.name.toLowerCase().endsWith('.csv') ? 'csv' : 'vcard'
    await task(async () => {
      input = await file.text()
      if (importFormat==='csv') {
        const result = await context.request<{columns:string[]}>('/import?'+scope(importFormat,destination),
          {method:'POST',body:JSON.stringify({text:input,inspect:true})})
        columns = result.columns
        mapping = Object.fromEntries(fields.map(([key]) => {
          const index = columns.findIndex(column => column.trim().toLowerCase()===key)
          return [key,index < 0 ? '' : String(index)]
        }))
      }
      fileName = file.name
    },'This file could not be read. Check that it is a CSV or vCard export.')
  }

  function data(confirmation?:string) {
    const chosen = Object.fromEntries(Object.entries(mapping)
      .filter(([,index]) => index!=='').map(([name,index]) => [name,Number(index)]))
    return {text:input,confirmation,skip_duplicates:skipDuplicates,...(importFormat==='csv'?{mapping:chosen}:{})}
  }
  async function review() {
    preview = await context.request('/import?'+scope(importFormat,destination),
      {method:'POST',body:JSON.stringify(data())})
    key = crypto.randomUUID()
  }
  async function apply() {
    if (!preview) return
    const result = await context.request<{affected:number}>('/import?'+scope(importFormat,destination),{
      method:'POST',body:JSON.stringify(data(preview.confirmation)),headers:{'Idempotency-Key':key}
    })
    clearFile()
    open = false
    await onimport(result.affected,destination)
  }
  async function download() {
    const parts:string[] = []
    let after:string|undefined
    do {
      const page:{text:string;next:string|null} = await context.request('/export?'+scope(exportFormat,book,after))
      parts.push(page.text)
      after = page.next ?? undefined
    } while (after)
    const file = new Blob(parts,{type:exportFormat === 'csv' ? 'text/csv;charset=utf-8' : 'text/vcard;charset=utf-8'})
    const url = URL.createObjectURL(file)
    const link = document.createElement('a')
    link.href = url
    link.download = 'contacts.'+(exportFormat==='csv'?'csv':'vcf')
    link.click()
    setTimeout(() => URL.revokeObjectURL(url),1000)
    open = false
  }
</script>

<Button onclick={() => start()}>Import or export</Button>
<Dialog bind:open title="Import or export contacts">
  {#if error}<Status kind="error">{error}</Status>{/if}
  <div class="fp-actions">
    <Button primary={!exporting} aria-pressed={!exporting} onclick={() => {exporting=false}} disabled={busy}>Import</Button>
    <Button primary={exporting} aria-pressed={exporting} onclick={() => {exporting=true}} disabled={busy}>Export</Button>
  </div>
  {#if exporting}
    <div class="fp-form">
      <label>Export format <select bind:value={exportFormat} disabled={busy}>
        <option value="csv">CSV</option><option value="vcard">vCard</option>
      </select></label>
      <p class="fp-hint">vCard files include the primary contact photograph.</p>
      <div><Button onclick={() => void task(download,'Export did not complete. Try again.')} disabled={busy}>Download address book</Button></div>
    </div>
  {:else}
    <div class="fp-form">
      <label>Import source <select bind:value={source} disabled={busy}>
        {#each Object.entries(guides) as [id,guide] (id)}<option value={id}>{guide.label}</option>{/each}
      </select></label>
      {#if guides[source].help}<p class="fp-hint">{guides[source].help}</p>{/if}
      <label>Destination address book
        <select bind:value={destination} disabled={busy} onchange={() => preview=undefined}>
          <option value="">Personal address book</option>
          {#each writable as item (item.id)}<option value={item.id}>{item.name}</option>{/each}
        </select>
      </label>
      <label>Import CSV or vCard <input type="file" accept=".csv,.vcf,.vcard,text/csv,text/vcard" onchange={choose} disabled={busy}></label>
      {#if fileName}<p class="fp-hint">{fileName}</p>{/if}
      {#if columns.length}
        <fieldset>
          <legend>Match CSV columns</legend>
          {#each fields as [id,label] (id)}
            <label>{label} <select bind:value={mapping[id]} disabled={busy} onchange={() => preview=undefined}>
              <option value="">Skip column</option>
              {#each columns as column,index}<option value={String(index)}>{column || `Column ${index+1}`}</option>{/each}
            </select></label>
          {/each}
          <details>
            <summary>More fields</summary>
            {#each fields.slice(5) as [id,label] (id)}
              <label>{label} <select bind:value={mapping[id]} disabled={busy} onchange={() => preview=undefined}>
                <option value="">Skip column</option>
                {#each columns as column,index}<option value={String(index)}>{column || `Column ${index+1}`}</option>{/each}
              </select></label>
            {/each}
          </details>
        </fieldset>
      {/if}
      {#if fileName}
        <label>Possible duplicates
          <select bind:value={skipDuplicates} onchange={() => preview=undefined} disabled={busy}>
            <option value={true}>Keep existing contacts and skip possible duplicates</option>
            <option value={false}>Import possible duplicates as separate contacts</option>
          </select>
        </label>
        <div><Button onclick={() => void task(review,'Preview could not be prepared. Check the column choices and contact fields.')} disabled={busy || (importFormat==='csv'&&!hasName)}>
          Preview import
        </Button></div>
      {/if}
      {#if preview}
        <Status kind="info">Review {preview.count} contact(s) before importing.</Status>
        {#if preview.knownSources}<p>{preview.knownSources} previously imported contact(s) will be skipped.</p>{/if}
        <ul class="preview-list">
          {#each preview.rows as row}
            <li><strong>{row.name}</strong> {row.email || row.telephone}
              {#if row.existingSource}<small>Already imported</small>
              {:else if row.possibleDuplicate}<small>Possible duplicate</small>{/if}
            </li>
          {/each}
        </ul>
        <div><Button primary onclick={() => void task(apply,'Import did not complete. Refresh the preview or retry.')} disabled={busy}>Import contacts</Button></div>
      {/if}
    </div>
  {/if}
</Dialog>

<style>
  .fp-form { margin-top:.75rem; }
  fieldset { display:grid; gap:.4rem; padding:.6rem; min-width:0; }
  .preview-list { margin:.1rem 0; min-width:0; max-height:12rem; overflow:auto; overflow-wrap:anywhere; }
  small { display:block; color:var(--muted); }
  p { margin:0; }
</style>
