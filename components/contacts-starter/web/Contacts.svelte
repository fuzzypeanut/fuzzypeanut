<script lang="ts">
  import {onMount, tick} from 'svelte'
  import Button from '../../design-system/src/Button.svelte'
  import Dialog from '../../design-system/src/Dialog.svelte'
  import Status from '../../design-system/src/Status.svelte'
  import Toolbar from '../../design-system/src/Toolbar.svelte'
  import TagPicker from '../../design-system/src/TagPicker.svelte'
  import PageHeader from '../../design-system/src/PageHeader.svelte'
  import ConnectedDevices from './ConnectedDevices.svelte'
  import AddressBookSharing from './AddressBookSharing.svelte'
  import ContactDuplicates from './ContactDuplicates.svelte'
  import ContactExchange from './ContactExchange.svelte'
  import ContactGallery, {type Gallery, type Photo} from './ContactGallery.svelte'
  import type {Context} from './main'

  type Label = 'home'|'work'|'mobile'|'other'
  type Value = {label:Label; value:string}
  type Profile = {givenName:string; familyName:string; organization:string; title:string; notes:string;
    emails:Value[]; phones:Value[]; addresses:Value[]; photo?:string}
  type Contact = {id:string; revision:number; name:string; email:string; telephone:string; profile?:Profile|null; gallery?:Gallery|null; groups?:string[]; labels?:string[]}
  type Fields = Pick<Contact,'name'|'email'|'telephone'> & {profile:Profile; gallery:Gallery; groups:string[]; labels:string[]}
  const emptyProfile = ():Profile => ({givenName:'',familyName:'',organization:'',title:'',notes:'',emails:[],phones:[],addresses:[]})
  const emptyGallery = ():Gallery => ({primaryCaption:'',additional:[]})
  const labels:Record<Label,string> = {home:'Home',work:'Work',mobile:'Mobile',other:'Other'}
  const sections = [
    {field:'emails', singular:'email address', title:'Additional email addresses', type:'email', max:254},
    {field:'phones', singular:'phone number', title:'Additional phone numbers', type:'tel', max:60},
    {field:'addresses', singular:'postal address', title:'Postal addresses', type:'text', max:500}
  ] as const
  type Page = {items:Contact[]; nextCursor:string|null}
  let {context}: {context:Context} = $props()
  type BookAccess = 'private'|'view'|'edit'
  type Book = {id:string; name:string; access:BookAccess; owned:boolean; revision:number; role:'owner'|'edit'|'view'}
  let books = $state<Book[]>([])
  let bookId = $state('')
  let activeBook = $derived(books.find(book => book.id === bookId))
  let readOnly = $derived(activeBook?.role === 'view')
  let sharingDialog = $state(false)
  let deleteBookDialog = $state(false)
  let bookDialog = $state(false)
  let bookName = $state('')
  let bookAccess = $state<BookAccess>('private')
  let editingBook = $state<Book>()
  let items = $state<Contact[]>([])
  let selected = $state<Contact>()
  let search = $state('')
  let appliedSearch = $state('')
  let groupFilter = $state<string[]>([])
  let labelFilter = $state<string[]>([])
  let mobileNav = $state(false)
  let appliedFilters = $state('')
  let selecting = $state(false)
  let selection = $state<{id:string;revision:number}[]>([])
  let bulkDialog = $state(false)
  let bulkAction = $state('addLabel')
  let category = $state('')
  let sort = $state('name')
  let cursor = $state<string|null>(null)
  let mode = $state<'list'|'view'|'new'|'edit'>('list')
  let fields = $state<Fields>({name:'',email:'',telephone:'',profile:emptyProfile(),gallery:emptyGallery(),groups:[],labels:[]})
  let pending = $state(false)
  let loaded = $state(false)
  let confirmDelete = $state(false)
  let notice = $state('')
  let error = $state('')
  let heading = $state<HTMLElement>()
  let listHeading = $state<HTMLElement>()
  let nameInput = $state<HTMLInputElement>()
  let retry: {signature:string; key:string}|undefined

  const endpoint = '/contacts'
  function scopedPath(id?:string) {
    const params = new URLSearchParams()
    if (id) params.set('id', id)
    if (bookId) params.set('book', bookId)
    return params.size ? endpoint + '?' + params : endpoint
  }
  const contactPath = (id:string) => scopedPath(id)

  async function loadBooks() {
    const response = await context.request<{items:Book[]}>('/books')
    books = response.items
    if (bookId && !books.some(book => book.id === bookId)) bookId = ''
  }

  // A book can stop being visible at any time (grant removed, group left, book deleted). Reload the books and,
  // when the selection is gone, fall back to the personal book with a notice. Returns whether it fell back.
  async function recoverSelection() {
    if (!bookId) return false
    const previous = bookId
    await loadBooks()
    if (bookId === previous) return false
    await switchBook('')
    notice = 'That address book is no longer available to you. Showing your personal address book.'
    return true
  }

  async function deleteBook() {
    if (!activeBook) return
    await mutation('DELETE','/books?id='+encodeURIComponent(activeBook.id),undefined,activeBook.revision)
    deleteBookDialog = false
    retry = undefined
    await loadBooks()
    await switchBook('')
    notice = 'Address book deleted.'
  }

  async function switchBook(value:string) {
    bookId = value
    resetSelection()
    groupFilter = []
    labelFilter = []
    items = []
    cursor = null
    mobileNav = false
    await back(false)
    await filter()
  }

  function changeBook(book?:Book) {
    editingBook = book
    bookName = book?.name ?? ''
    bookAccess = book?.access ?? 'private'
    bookDialog = true
  }

  async function saveBook() {
    const path = editingBook ? '/books?id='+encodeURIComponent(editingBook.id) : '/books'
    const book = await mutation(editingBook ? 'PUT' : 'POST',path,{name:bookName,access:bookAccess},editingBook?.revision)
    await loadBooks()
    bookDialog = false
    retry = undefined
    await switchBook(book.id)
    notice = 'Address book saved.'
  }

  async function list(next?:string) {
    const parameters = new URLSearchParams({q:appliedSearch,sort})
    if (next) parameters.set('cursor', next)
    if (groupFilter.length) parameters.set('groups', groupFilter.join(','))
    if (labelFilter.length) parameters.set('labels', labelFilter.join(','))
    if (bookId) parameters.set('book', bookId)
    const page = await context.request<Page>(endpoint + '?' + parameters)
    items = next ? [...items, ...page.items] : page.items
    cursor = page.nextCursor
    loaded = true
  }

  async function run(task:()=>Promise<void>) {
    if (pending) return
    pending = true
    error = ''
    notice = ''
    try { await task() }
    catch (reason) {
      if (!context.signal.aborted) {
        const status = typeof reason === 'object' && reason ? Reflect.get(reason,'status') : undefined
        const code = typeof reason === 'object' && reason ? Reflect.get(reason,'code') : undefined
        // Access to the selected book may have changed since it was loaded.
        if ((status === 403 || status === 404) && await recoverSelection().catch(() => false)) return
        error = code === 'BOOK_NOT_EMPTY' ? 'Move or delete the contacts in this address book before deleting it.' :
          status === 412 ? 'This contact changed. Return to the list and open it again.' :
          status === 403 ? 'You can view this address book but not change it.' :
          status === 404 ? 'This contact could not be found.' :
          'Contacts could not complete the request. Try again.'
      }
    } finally { pending = false }
  }

  function filterKey() {
    return JSON.stringify([search.trim(), sort, groupFilter, labelFilter])
  }
  async function filter() {
    appliedSearch = search.trim()
    appliedFilters = filterKey()
    resetSelection()
    cursor = null
    await list()
  }

  function categorySource(kind:'group'|'label', book:string) {
    return async (query:string) => {
      const params = new URLSearchParams({kind,q:query})
      if (book) params.set('book',book)
      return (await context.request<{items:string[]}>('/categories?'+params)).items
    }
  }

  let suggestGroups = $derived(categorySource('group',bookId))
  let suggestLabels = $derived(categorySource('label',bookId))

  // PRD 0042: actions other applications contribute to this contact view. The Shell draws them; Contacts only names
  // its own point and supplies the current contact's values when one is chosen.
  let actionsAnchor = $state<HTMLElement>()
  const contactActions = 'org.fuzzypeanut.contacts.contact-actions'
  $effect(() => {
    const anchor = actionsAnchor
    const id = mode === 'view' ? selected?.id : undefined
    const actions = context.actions
    if (!anchor || !id || !actions) return
    return actions.mount(anchor, {point: contactActions, values: () => {
      const current = selected
      if (!current || current.id !== id) return {}
      const values: Record<string, string> = {id: current.id}
      if (current.email) values.email = current.email
      if (current.name) values.displayName = current.name
      return values
    }})
  })

  $effect(() => {
    const key = filterKey()
    if (!loaded || pending || key === appliedFilters) return
    const timer = window.setTimeout(() => void run(filter), 250)
    return () => window.clearTimeout(timer)
  })

  async function open(id:string) {
    selected = await context.request<Contact>(contactPath(id))
    mode = 'view'
    confirmDelete = false
    await tick()
    heading?.focus()
  }

  async function form(newContact:boolean) {
    fields = !newContact && selected
      ? {name:selected.name,email:selected.email,telephone:selected.telephone,
          profile:selected.profile ? $state.snapshot(selected.profile) : emptyProfile(),
          gallery:selected.gallery ? $state.snapshot(selected.gallery) : emptyGallery(),
          groups:[...selected.groups ?? []],labels:[...selected.labels ?? []]}
      : {name:'',email:'',telephone:'',profile:emptyProfile(),gallery:emptyGallery(),groups:[],labels:[]}
    confirmDelete = false
    mode = newContact ? 'new' : 'edit'
    await tick()
    nameInput?.focus()
  }

  function photos(contact: {profile?:Profile|null;gallery?:Gallery|null}):Photo[] {
    const primary = contact.profile?.photo ? [{pixels:contact.profile.photo,caption:contact.gallery?.primaryCaption ?? ''}] : []
    return [...primary,...contact.gallery?.additional ?? []]
  }

  function updatePhotos(updated:Photo[]) {
    const [primary,...additional] = updated
    if (primary) fields.profile.photo = primary.pixels
    else delete fields.profile.photo
    fields.gallery = {primaryCaption:primary?.caption ?? '',additional}
  }

  async function choosePhoto(event:Event) {
    const input = event.currentTarget as HTMLInputElement
    const file = input.files?.[0]
    input.value = ''
    if (!file || photos(fields).length >= 4) return
    await run(async () => {
      if (!['image/png','image/jpeg','image/webp'].includes(file.type) || file.size > 5*1024*1024) {
        error = 'Choose a PNG, JPEG or WebP image under 5 MB.'
        return
      }
      let image:ImageBitmap
      try { image = await createImageBitmap(file) } catch {
        error = 'This photo could not be opened.'
        return
      }
      try {
        const canvas = document.createElement('canvas')
        canvas.width = canvas.height = 128
        const context = canvas.getContext('2d')
        if (!context) throw new Error('Photo processing unavailable')
        context.fillStyle = '#fff'
        context.fillRect(0,0,128,128)
        const side = Math.min(image.width, image.height)
        context.drawImage(image,(image.width-side)/2,(image.height-side)/2,side,side,0,0,128,128)
        const data = context.getImageData(0,0,128,128).data
        const pixels = []
        for (let pixel=0; pixel<data.length; pixel+=4) {
          pixels.push(String.fromCharCode(data[pixel],data[pixel+1],data[pixel+2]))
        }
        updatePhotos([...photos(fields),{pixels:btoa(pixels.join('')),caption:''}])
      } finally { image.close() }
    })
  }

  async function back(focus = true) {
    mode = 'list'
    confirmDelete = false
    await tick()
    if (focus) listHeading?.focus()
  }

  function mutation(method:string, path:string, payload?:Fields|{name:string;access:BookAccess}|{selection:{id:string;revision:number}[]; operation:{action:string;name?:string}}, revision?:number) {
    const body = payload ? JSON.stringify(payload) : undefined
    const signature = JSON.stringify([method, path, body, revision])
    if (retry?.signature !== signature) retry = {signature,key:crypto.randomUUID()}
    const headers:Record<string,string> = {'Idempotency-Key':retry.key}
    if (revision !== undefined) headers['If-Match'] = `"${revision}"`
    return context.request<{id:string; affected?:number}>(path,{method,body,headers})
  }

  async function save() {
    const editing = mode === 'edit' ? selected : undefined
    const saved = await mutation(editing ? 'PUT' : 'POST', editing ? contactPath(editing.id) : scopedPath(),
      fields, editing?.revision)
    await open(saved.id)
    await list()
    retry = undefined
    notice = editing ? 'Contact updated.' : 'Contact created.'
  }

  function resetSelection() {
    selecting = false
    selection = []
  }

  function selectContact(contact:Contact, checked:boolean) {
    if (checked && selection.length < 100) selection = [...selection,{id:contact.id,revision:contact.revision}]
    else if (!checked) selection = selection.filter(item => item.id !== contact.id)
  }

  async function applyBulk() {
    const path = '/bulk' + (bookId ? '?book='+encodeURIComponent(bookId) : '')
    const operation = bulkAction === 'delete' ? {action:bulkAction} : {action:bulkAction,name:category.trim()}
    const result = await mutation('POST',path,{selection,operation})
    bulkDialog = false
    resetSelection()
    retry = undefined
    await back(false)
    await list()
    notice = `${result.affected ?? 0} contact(s) updated.`
  }

  async function remove() {
    if (!selected) return
    await mutation('DELETE',contactPath(selected.id),undefined,selected.revision)
    await list()
    retry = undefined
    await back()
    notice = 'Contact deleted.'
  }

  function initials(name:string) {
    return name.trim().split(/\s+/u).slice(0,2).map(word => Array.from(word)[0]).join('').toLocaleUpperCase()
  }

  onMount(() => { void run(async () => { await loadBooks(); await filter() }) })
</script>

<div class="fp-page contacts-workspace">
  <PageHeader title="Contacts">
    {#snippet actions()}
      <div class="fp-toolbar primary-toolbar" role="group" aria-label="Contacts actions">
      {#if !readOnly}<Button primary onclick={() => {mobileNav=false; void form(true)}} disabled={pending}>New contact</Button>{/if}
      {#if loaded}
        <label class="search-control">Search contacts
          <input class="fp-input" type="search" bind:value={search} maxlength="160" placeholder="Name, email or phone" oninput={() => {mobileNav=false; if (mode === 'view') void back(false)}}>
        </label>
      {/if}
      </div>
    {/snippet}
  </PageHeader>

  <Dialog bind:open={bookDialog} title={editingBook ? 'Address book settings' : 'New address book'}>
    {#if bookDialog && error}<Status kind="error">{error}</Status>{/if}
    <form class="fp-form" onsubmit={(event) => {event.preventDefault(); void run(saveBook)}}>
      <label>Book name <input bind:value={bookName} maxlength="100" required></label>
      <label>Who can access this book?
        <select bind:value={bookAccess}>
          <option value="private">Only me</option>
          <option value="view">Organization members with Contacts access can view</option>
          <option value="edit">Organization members with Contacts access can edit</option>
        </select>
      </label>
      <div class="fp-actions"><Button primary type="submit" disabled={pending}>Save address book</Button></div>
    </form>
  </Dialog>
  {#if sharingDialog && activeBook}<AddressBookSharing {context} book={activeBook} bind:open={sharingDialog}/>{/if}
  <Dialog bind:open={deleteBookDialog} title="Delete address book">
    {#if deleteBookDialog && error}<Status kind="error">{error}</Status>{/if}
    <p>Delete <strong>{activeBook?.name}</strong>? Everyone it is shared with loses access. Only an empty address book can be deleted.</p>
    <div class="fp-actions">
      <Button onclick={() => deleteBookDialog = false} disabled={pending}>Cancel</Button>
      <Button primary onclick={() => void run(deleteBook)} disabled={pending}>Confirm deletion</Button>
    </div>
  </Dialog>
  {#if error}<Status kind="error">{error}</Status>{/if}
  {#if notice}<Status kind="success">{notice}</Status>{/if}
  {#if !loaded && pending}<Status kind="loading">Loading contacts…</Status>{/if}
  {#if !loaded && error}<Button onclick={() => void run(() => list())}>Try again</Button>{/if}

  <Dialog bind:open={bulkDialog} title="Bulk contact actions">
    <p>{selection.length} selected contacts</p>
    {#if bulkDialog && error}<Status kind="error">{error}</Status>{/if}
    <form class="fp-form" onsubmit={event => {event.preventDefault(); void run(applyBulk)}}>
      <label>Action <select bind:value={bulkAction}>
        <option value="addLabel">Add a label</option><option value="removeLabel">Remove a label</option>
        <option value="addGroup">Add to a group</option><option value="removeGroup">Remove from a group</option>
        <option value="delete">Delete contacts</option>
      </select></label>
      {#if bulkAction !== 'delete'}
        <label>Group or label name <input bind:value={category} maxlength="60" required></label>
      {:else}
        <p class="fp-danger">This permanently deletes the selected contacts from this book.</p>
      {/if}
      <div><Button type="submit" primary disabled={pending}>{bulkAction === 'delete' ? 'Confirm deletion' : 'Apply to selected contacts'}</Button></div>
    </form>
  </Dialog>
  {#if loaded || mode !== 'list'}
    <div class="address-book" class:show-detail={mode !== 'list'} class:show-navigation={mobileNav} aria-busy={pending}>
      <aside class="book-nav" aria-label="Contacts navigation">
        <div class="mobile-navigation"><Button onclick={() => {mobileNav=false; void tick().then(() => listHeading?.focus())}}>Back to contacts</Button></div>
        <h2>Address books</h2>
        <label class="fp-field">Address book
          <select value={bookId} onchange={event => void run(() => switchBook(event.currentTarget.value))} disabled={pending}>
            <option value="">Personal address book</option>
            {#each books as book (book.id)}
              <option value={book.id}>{book.name}{!book.owned ? (book.role === 'edit' ? ' · Shared, can edit' : ' · Shared, view only') : book.access !== 'private' ? ' · Shared' : ''}</option>
            {/each}
          </select>
        </label>
        {#if readOnly}<p class="fp-subtle">View-only shared book</p>{/if}
        <TagPicker label="Groups" values={groupFilter} onchange={value => groupFilter=value} suggest={suggestGroups}/>
        <TagPicker label="Labels" values={labelFilter} onchange={value => labelFilter=value} suggest={suggestLabels}/>
        <details class="management">
          <summary>Manage Contacts</summary>
          <div>
            <Button onclick={() => changeBook()} disabled={pending}>New address book</Button>
            {#if activeBook?.role === 'owner'}
              <Button onclick={() => changeBook(activeBook)} disabled={pending}>Book settings</Button>
              <Button onclick={() => sharingDialog = true} disabled={pending}>Share address book</Button>
              <Button onclick={() => deleteBookDialog = true} disabled={pending}>Delete address book</Button>
            {/if}
            <ContactExchange {context} book={bookId} {books} onimport={async (count,destination) => {
              if (destination !== bookId) await switchBook(destination)
              else await list()
              notice = `${count} contact(s) imported.`
            }}/>
            {#if !readOnly}<ContactDuplicates {context} book={bookId} onmerge={async () => {
              await back(false)
              await list()
              notice = 'Contacts merged.'
            }}/>{/if}
            <ConnectedDevices {context} {books}/>
          </div>
        </details>
      </aside>
      <section class="contact-index" aria-label="Contact list">
        <header class="section-head">
          <div class="mobile-navigation"><Button onclick={() => mobileNav=true}>Address books and filters</Button></div>
          <h2 tabindex="-1" bind:this={listHeading}>All contacts</h2>
          <label class="fp-field">Sort by
            <select bind:value={sort} disabled={pending}>
              <option value="name">Name (A–Z)</option>
              <option value="name-desc">Name (Z–A)</option>
              <option value="recent">Recently edited</option>
            </select>
          </label>
        </header>
    {#if !readOnly && items.length}
      <Toolbar label="Contact selection">
        <Button onclick={() => {if (selecting) resetSelection(); else selecting=true}} disabled={pending}>
          {selecting ? 'Cancel selection' : 'Select contacts'}
        </Button>
        {#if selecting}
          <span role="status">{selection.length} selected</span>
          <Button onclick={() => items.forEach(contact => {
            if (!selection.some(item => item.id === contact.id)) selectContact(contact,true)
          })} disabled={pending || selection.length >= 100}>Select loaded contacts</Button>
          <Button primary onclick={() => {bulkAction='addLabel'; category=''; bulkDialog=true}} disabled={!selection.length || pending}>Bulk actions</Button>
        {/if}
      </Toolbar>
    {/if}
        {#if loaded && !items.length}
          <div class="empty-state"><Status kind="empty">
            {#if appliedSearch || groupFilter.length || labelFilter.length}
              <h2>No matching contacts.</h2>
              <p>Try a different search or remove a filter.</p>
            {:else}
              <h2>No contacts yet.</h2>
              <p>Add a contact to this address book.</p>
            {/if}
          </Status></div>
        {/if}
        <ul>
          {#each items as contact (contact.id)}
            <li class:with-selection={selecting}>
              {#if selecting}
                <input type="checkbox" aria-label={'Select '+contact.name}
                  checked={selection.some(item => item.id === contact.id)}
                  disabled={pending || (selection.length >= 100 && !selection.some(item => item.id === contact.id))}
                  onchange={event => selectContact(contact,event.currentTarget.checked)}>
              {/if}
              <button class="contact-row" type="button" aria-label={contact.name} aria-current={mode === 'view' && selected?.id === contact.id ? 'true' : undefined}
                onclick={() => void run(() => open(contact.id))} disabled={pending}>
                <span class="avatar" aria-hidden="true">{initials(contact.name)}</span>
                <span class="row-text"><strong>{contact.name}</strong>
                  {#if contact.email || contact.telephone}<small>{contact.email || contact.telephone}</small>{/if}
                </span>
              </button>
            </li>
          {/each}
        </ul>
        {#if cursor}
          <div class="pagination"><Button onclick={() => void run(() => list(cursor ?? undefined))} disabled={pending}>More contacts</Button></div>
        {/if}
      </section>

      <section class="contact-content" aria-label={mode === 'view' ? 'Contact details' : 'Address book'}>
        {#if mode !== 'list'}
          <div class="back"><Button onclick={() => void back()} disabled={pending}>← All contacts</Button></div>
        {/if}
        {#if mode === 'view' && selected}
          <div class="profile-heading">
            {#if !photos(selected).length}<span class="avatar large" aria-hidden="true">{initials(selected.name)}</span>{/if}
            <h2 tabindex="-1" bind:this={heading}>{selected.name}</h2>
          </div>
          {#if !readOnly}<Toolbar label="Contact actions">
            <Button onclick={() => void form(false)} disabled={pending}>Edit contact</Button>
            <Button onclick={() => confirmDelete = true} disabled={pending}>Delete contact</Button>
          </Toolbar>{/if}
          <div class="contact-actions" bind:this={actionsAnchor}></div>
          <ContactGallery photos={photos(selected)}/>
          {#if selected.groups?.length || selected.labels?.length}
            <dl class="fp-facts profile">
              {#if selected.groups?.length}<div><dt>Groups</dt><dd>{selected.groups.join(', ')}</dd></div>{/if}
              {#if selected.labels?.length}<div><dt>Labels</dt><dd>{selected.labels.join(', ')}</dd></div>{/if}
            </dl>
          {/if}
          <dl class="fp-facts profile">
            {#if selected.email}<div><dt>Email address</dt><dd>{selected.email}</dd></div>{/if}
            {#if selected.telephone}<div><dt>Telephone number</dt><dd>{selected.telephone}</dd></div>{/if}
          </dl>
          {#if selected.profile}
            {@const profile = selected.profile}
            {#if profile.givenName || profile.familyName || profile.organization || profile.title}
              <section class="profile-section" aria-label="Personal and work details">
                <h3>Personal and work details</h3>
                <dl class="fp-facts profile">
                  {#if profile.givenName || profile.familyName}<div><dt>Full name</dt><dd>{[profile.givenName,profile.familyName].filter(Boolean).join(' ')}</dd></div>{/if}
                  {#if profile.organization}<div><dt>Organization</dt><dd>{profile.organization}</dd></div>{/if}
                  {#if profile.title}<div><dt>Job title</dt><dd>{profile.title}</dd></div>{/if}
                </dl>
              </section>
            {/if}
            {#each sections as section (section.field)}
              {#if profile[section.field].length}
                <section class="profile-section" aria-label={section.title}>
                  <h3>{section.title}</h3>
                  <dl class="fp-facts profile">
                    {#each profile[section.field] as entry}
                      <div><dt>{labels[entry.label]}</dt><dd class="multiline">{entry.value}</dd></div>
                    {/each}
                  </dl>
                </section>
              {/if}
            {/each}
            {#if profile.notes}<section class="profile-section" aria-label="Notes"><h3>Notes</h3><p class="multiline">{profile.notes}</p></section>{/if}
          {/if}
          {#if !selected.email && !selected.telephone && !selected.profile?.emails.length && !selected.profile?.phones.length}
            <p class="fp-subtle">No email address or phone number saved.</p>
          {/if}
          <Dialog bind:open={confirmDelete} title="Delete contact">
            <p>Delete <strong>{selected.name}</strong> from this address book?</p>
            {#snippet footer()}
              <Button onclick={() => confirmDelete = false} disabled={pending}>Cancel</Button>
              <Button primary onclick={() => void run(remove)} disabled={pending}>Confirm deletion</Button>
            {/snippet}
          </Dialog>
        {:else if mode === 'new' || mode === 'edit'}
          <h2>{mode === 'edit' ? 'Edit contact' : 'New contact'}</h2>
          <form class="fp-form" onsubmit={(event) => {event.preventDefault(); void run(save)}}>
            <fieldset>
              <legend>Photographs</legend>
              <ContactGallery photos={photos(fields)} edit onchange={updatePhotos} onupload={choosePhoto} {pending}/>
            </fieldset>
            <label>Display name <input bind:this={nameInput} bind:value={fields.name} maxlength="160" required></label>
            <label>Email address <input type="email" bind:value={fields.email} maxlength="254"></label>
            <label>Telephone number <input type="tel" bind:value={fields.telephone} maxlength="60"></label>
            <fieldset>
              <legend>Personal and work details</legend>
              <div class="profile-name">
                <label>Given name <input bind:value={fields.profile.givenName} maxlength="160"></label>
                <label>Family name <input bind:value={fields.profile.familyName} maxlength="160"></label>
              </div>
              <label>Organization <input bind:value={fields.profile.organization} maxlength="160"></label>
              <label>Job title <input bind:value={fields.profile.title} maxlength="160"></label>
            </fieldset>
            {#each sections as section (section.field)}
              <fieldset>
                <legend>{section.title}</legend>
                {#each fields.profile[section.field] as entry, index (entry)}
                  <div class="typed-field">
                    <label>Label for {section.singular} {index+1}
                      <select bind:value={entry.label}>
                        {#each Object.entries(labels) as [key,caption] (key)}<option value={key}>{caption}</option>{/each}
                      </select>
                    </label>
                    {#if section.field === 'addresses'}
                      <label>Postal address {index+1}<textarea bind:value={entry.value} maxlength={section.max} rows="2" required></textarea></label>
                    {:else}
                      <label>{section.singular === 'email address' ? 'Email address' : 'Phone number'} {index+1}
                        <input type={section.type} bind:value={entry.value} maxlength={section.max} required>
                      </label>
                    {/if}
                    <Button aria-label={`Remove ${section.singular} ${index+1}`} onclick={() => fields.profile[section.field].splice(index,1)}>Remove</Button>
                  </div>
                {/each}
                <div><Button onclick={() => fields.profile[section.field].push({label:'other',value:''})}
                  disabled={fields.profile[section.field].length >= 8}>Add {section.singular}</Button></div>
              </fieldset>
            {/each}
            <TagPicker label="Groups" values={fields.groups} onchange={value => fields.groups=value} suggest={suggestGroups} create/>
            <TagPicker label="Labels" values={fields.labels} onchange={value => fields.labels=value} suggest={suggestLabels} create/>
            <label>Notes <textarea bind:value={fields.profile.notes} maxlength="2000" rows="3"></textarea></label>
            <div class="fp-actions form-actions">
              <Button primary type="submit" disabled={pending}>Save contact</Button>
              <Button onclick={() => mode === 'edit' && selected ? void run(() => open(selected!.id)) : void back()} disabled={pending}>Cancel</Button>
            </div>
          </form>
        {:else}
          <div class="selection-prompt"><p>Select a contact to see their details.</p></div>
        {/if}
      </section>
    </div>
  {/if}
</div>

<style>
  .contacts-workspace { width:100%; }
  .primary-toolbar { align-items:end; padding-block:0; }
  .search-control { display:grid; gap:.25rem; min-width:min(16rem,100%); }
  .address-book { display:grid; grid-template-columns:minmax(10rem, .8fr) minmax(12rem, 1.25fr) minmax(0, 2fr); border:1px solid var(--divider); border-radius:var(--radius); background:var(--surface); min-height:70dvh; align-items:stretch; }
  .book-nav { display:grid; align-content:start; gap:.65rem; min-width:0; padding:.85rem; border-inline-end:1px solid var(--divider); background:var(--sidebar); }
  .book-nav h2 { margin:0; font-size:1rem; }
  .management { border-top:1px solid var(--divider); padding-top:.65rem; }
  .management summary { cursor:pointer; font-weight:600; }
  .management > div { display:grid; gap:.45rem; margin-top:.55rem; }
  .mobile-navigation { display:none; }
  .contact-index { min-width:0; border-inline-end:1px solid var(--divider); }
  .section-head { display:grid; gap:.55rem; padding:.85rem 1rem; border-bottom:1px solid var(--divider); }
  .section-head h2 { margin:0; font-size:1rem; }
  ul { list-style:none; padding:0; margin:0; }
  li + li { border-top:1px solid var(--divider); }
  .with-selection { display:flex; align-items:center; padding-inline-start:.75rem; }
  .contact-row { display:flex; gap:.75rem; align-items:center; width:100%; text-align:start; border:0; background:none; padding:var(--row-pad) 1rem; min-height:3.5rem; color:var(--text); cursor:pointer; }
  .contact-row:hover { background:var(--hover); }
  .contact-row[aria-current=true] { background:var(--selected); box-shadow:inset 3px 0 var(--accent); }
  .row-text { min-width:0; display:grid; }
  .row-text > * { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  small { color:var(--muted); }
  .avatar { display:grid; place-items:center; flex:none; width:2.25rem; height:2.25rem; border:1px solid var(--divider); border-radius:50%; background:var(--selected); color:var(--text); font-weight:650; }
  .large { width:3.25rem; height:3.25rem; font-size:1.2rem; }
  .contact-content { min-width:0; padding:clamp(1rem,3vw,1.75rem); overflow-wrap:anywhere; }
  .contact-content h2 { margin:0 0 1rem; font-size:1.35rem; line-height:1.25; }
  .profile-heading { display:flex; align-items:center; gap:1rem; margin-bottom:.6rem; }
  .profile-heading h2 { margin:0; }
  .profile { gap:1rem; margin-top:1rem; }
  .profile dt { margin-bottom:.2rem; }
  .profile dd { font-weight:550; }
  .profile-section { border-top:1px solid var(--divider); margin-top:1.1rem; padding-top:.75rem; }
  .profile-section h3 { margin:0; font-size:1rem; }
  .multiline { white-space:pre-wrap; }
  fieldset { min-inline-size:0; margin:0; padding:.75rem; border:1px solid var(--divider); border-radius:var(--radius); display:grid; gap:.65rem; }
  legend { font-weight:650; padding-inline:.25rem; }
  .contact-content .fp-form { max-width:37rem; }
  .profile-name, .typed-field { display:grid; gap:.65rem; grid-template-columns:repeat(auto-fit,minmax(min(100%, 9rem),1fr)); }
  .typed-field { align-items:end; border-bottom:1px solid var(--divider); padding-bottom:.65rem; }
  textarea { width:100%; font:inherit; color:var(--text); background:var(--surface); border:1px solid var(--line); border-radius:var(--radius); padding:.45rem; resize:vertical; }
  .form-actions { margin-top:.4rem; }
  .pagination { padding:.75rem 1rem; }
  .empty-state { padding:.75rem; }
  .empty-state h2 { color:var(--text); margin:.2rem 0; font-size:1.2rem; }
  .empty-state p { margin:.3rem 0; }
  .selection-prompt { display:grid; place-items:center; min-height:17rem; color:var(--muted); text-align:center; }
  .back { display:none; }
  @media (max-width:66rem) {
    .address-book { grid-template-columns:minmax(0,1fr); min-height:0; }
    .contact-index { border:0; }
    .book-nav, .address-book:not(.show-detail) .contact-content, .show-detail .contact-index { display:none; }
    .show-navigation .book-nav { display:grid; border:0; }
    .show-navigation .contact-index, .show-navigation .contact-content { display:none; }
    .mobile-navigation { display:block; }
    .back { display:block; margin-bottom:1rem; }
  }
</style>
