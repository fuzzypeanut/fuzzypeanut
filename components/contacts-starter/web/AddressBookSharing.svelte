<script lang="ts">
  import Button from '../../design-system/src/Button.svelte'
  import Dialog from '../../design-system/src/Dialog.svelte'
  import RecipientPicker, { type ShareRecipient, type RecipientPage } from '../../design-system/src/RecipientPicker.svelte'
  import type { Context } from './main'

  type Role = 'view' | 'edit'
  type Grant = { bookId: string; granteeId?: string; groupId?: string; role: Role | null; displayName?: string; disambiguator?: string }
  type Permissions = { revision: number; grants: Grant[] }
  let { context, book, open = $bindable(true) }: {
    context: Context; book: { id: string; name: string }; open?: boolean
  } = $props()

  const levels: [Role, string][] = [['view', 'Can view contacts'], ['edit', 'Can edit contacts']]
  const form = $props.id()
  let permissions = $state<Permissions>()
  let recipient = $state<ShareRecipient>()
  let editing = $state<Grant>()
  let pickerKey = $state(0)
  let role = $state<Role>('view')
  let busy = $state(false)
  let error = $state('')
  let pending: { body: string; key: string } | undefined

  async function load() {
    try {
      permissions = await context.request<Permissions>('/books/shares?book=' + encodeURIComponent(book.id))
    } catch (failure) {
      error = Reflect.get(Object(failure), 'status') === 403 ? 'Only the owner can manage sharing for this address book.'
        : 'Sharing could not be loaded.'
    }
  }

  $effect(() => { void load() })

  function label(grant: Grant) {
    return [grant.displayName ?? (grant.groupId ? 'Unavailable group' : 'Unavailable person'), grant.disambiguator]
      .filter(Boolean).join(' · ')
  }

  function submit() {
    if (editing) void change(editing.groupId ? 'group' : 'account', editing.groupId ?? editing.granteeId ?? '', role)
    else if (recipient) void change(recipient.kind, recipient.id, role)
  }

  async function change(kind: 'account' | 'group', target: string, level: Role | null) {
    if (!permissions || busy) return
    busy = true
    error = ''
    const revision = permissions.revision
    const subject = kind === 'group' ? { groupId: target } : { granteeId: target }
    const body = JSON.stringify({ revision, grant: { bookId: book.id, ...subject, role: level } })
    if (pending?.body !== body) pending = { body, key: crypto.randomUUID() }
    try {
      await context.request('/books/shares', { method: 'POST', headers: {
        'Content-Type': 'application/json', 'Idempotency-Key': pending.key, 'If-Match': '"' + revision + '"'
      }, body })
      pending = undefined
      recipient = undefined
      editing = undefined
      pickerKey += 1
    } catch (failure) {
      const status = Reflect.get(Object(failure), 'status')
      error = status === 412 ? 'Sharing changed elsewhere. The current permissions are shown; review them and try again.'
        : status === 403 ? 'This person or group cannot be given access.'
        : status === 409 ? 'This address book has reached its sharing limit.'
        : 'The sharing change failed.'
    } finally {
      busy = false
    }
    await load()
  }

  function search(query: string, cursor: string | undefined, signal: AbortSignal) {
    return context.request<RecipientPage>('/books/shares/search', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
      body: JSON.stringify({ bookId: book.id, query, cursor })
    })
  }
</script>

<Dialog bind:open title={'Share ' + book.name} footer={actions}>
  {#if error}<p role="alert">{error}</p>{/if}
  {#if permissions}
    {#if permissions.grants.length}
      <ul aria-label="People and groups with access">
        {#each permissions.grants as grant (grant.groupId ? 'group:' + grant.groupId : grant.granteeId)}
          <li>
            <span>{label(grant)} · {levels.find(([value]) => value === grant.role)?.[1]}</span>
            <Button disabled={busy || !grant.displayName} onclick={() => {
              editing = grant
              role = grant.role ?? 'view'
            }}>Change access</Button>
            <Button disabled={busy} onclick={() => change(grant.groupId ? 'group' : 'account', grant.groupId ?? grant.granteeId ?? '', null)}>Remove access</Button>
          </li>
        {/each}
      </ul>
    {:else}
      <p>No people or groups have been given access yet.</p>
    {/if}
    <form id={form} onsubmit={event => { event.preventDefault(); submit() }}>
      {#if editing}
        <p>Changing access for {label(editing)}</p>
        <Button disabled={busy} onclick={() => editing = undefined}>Choose another person or group</Button>
      {:else}
        {#key pickerKey}
          <RecipientPicker disabled={busy} {search} onselect={value => recipient = value} />
        {/key}
      {/if}
      <label>Permission <select class="fp-input" bind:value={role}>{#each levels as [value, text] (value)}<option {value}>{text}</option>{/each}</select></label>
    </form>
  {:else if !error}
    <p role="status">Loading permissions…</p>
  {/if}
</Dialog>

{#snippet actions()}
  <Button disabled={busy} onclick={() => open = false}>Close</Button>
  {#if permissions}<Button primary type="submit" {form} disabled={busy || (!editing && !recipient)}>Save access</Button>{/if}
{/snippet}

<style>
  form, label { display:grid; gap:.4rem; }
  ul { padding:0; list-style:none; }
  li { display:flex; flex-wrap:wrap; align-items:center; gap:.35rem; margin:.4rem 0; overflow-wrap:anywhere; }
</style>
