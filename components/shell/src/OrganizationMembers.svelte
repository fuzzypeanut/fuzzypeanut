<script lang="ts">
  import {administration, ApiError, type OrganizationMembers} from '../../sdk-typescript/src/index'
  import Button from '../../design-system/src/Button.svelte'
  import Dialog from '../../design-system/src/Dialog.svelte'
  import PageHeader from '../../design-system/src/PageHeader.svelte'
  import Status from '../../design-system/src/Status.svelte'

  let {organization}: {organization: string} = $props()
  let catalog = $state<OrganizationMembers>()
  let member = $state('')
  let newMember = $state('')
  let addition = $state<{revision: number}>()
  let addError = $state('')
  let attempted: {member: string; revision: number; requestId: string} | undefined
  let opened = $state(false)
  let busy = $state(false)
  let message = $state('')
  let error = $state('')
  let removalDenied = $state(false)
  let scope: AbortController
  let confirmation = $state<{member: string; revision: number; requestId: string}>()

  async function load(org: string, signal: AbortSignal) {
    try {
      const current = await administration.organizationMembers(org, signal)
      if (!signal.aborted) { catalog = current; removalDenied = false }
    } catch (failure) {
      if (signal.aborted) return
      catalog = undefined
      removalDenied = failure instanceof ApiError && failure.status === 403
      error = failure instanceof ApiError && failure.status === 403
        ? 'You do not have permission to remove members from this organization.'
        : 'Organization membership is unavailable.'
    }
  }

  async function loadAddition(org: string, signal: AbortSignal) {
    try {
      const current = await administration.memberAddition(org, signal)
      if (!signal.aborted) addition = current
    } catch (failure) {
      if (signal.aborted) return
      addition = undefined
      if (!(failure instanceof ApiError && failure.status === 403)) addError = 'Member addition is unavailable.'
    }
  }

  async function add(event: SubmitEvent) {
    event.preventDefault()
    if (!addition || !newMember || busy) return
    const org = organization
    const signal = scope.signal
    const account = newMember.trim().toLowerCase()
    if (attempted?.member !== account) {
      attempted = {member:account, revision:addition.revision, requestId:crypto.randomUUID()}
    }
    addError = ''
    message = ''
    busy = true
    try {
      await administration.addOrganizationMember(org, account, attempted.revision, attempted.requestId, signal)
      if (signal.aborted) return
      attempted = undefined
      newMember = ''
      message = 'Membership added.'
      await Promise.all([loadAddition(org, signal), load(org, signal)])
    } catch (failure) {
      if (signal.aborted) return
      if (failure instanceof ApiError && [400,401,403,409].includes(failure.status)) {
        attempted = undefined
        addError = 'The membership could not be added. Check the account ID and current organization.'
        await loadAddition(org, signal)
      } else {
        addError = 'Addition could not be confirmed. Retrying checks the same request.'
      }
    } finally { if (!signal.aborted) busy = false }
  }

  $effect(() => {
    const org = organization
    const controller = new AbortController()
    scope = controller
    if (org) void Promise.all([load(org, controller.signal), loadAddition(org, controller.signal)])
    return () => controller.abort()
  })

  function prepare() {
    if (!catalog?.removableMembers.includes(member)) return
    confirmation = {member, revision:catalog.revision, requestId:crypto.randomUUID()}
    opened = true
  }

  async function remove() {
    if (!confirmation || busy) return
    const signal = scope.signal
    const org = organization
    const command = confirmation
    error = ''
    message = ''
    busy = true
    try {
      await administration.removeOrganizationMember(org, command.member, command.revision, command.requestId, signal)
      if (signal.aborted) return
      opened = false
      confirmation = undefined
      member = ''
      message = 'Membership removed.'
      await Promise.all([load(org, signal), loadAddition(org, signal)])
      document.getElementById('organization-members-heading')?.focus()
    } catch (failure) {
      if (signal.aborted) return
      if (failure instanceof ApiError && [401,403,409].includes(failure.status)) {
        opened = false
        confirmation = undefined
        await load(org, signal)
        if (catalog) error = 'The member could not be removed. Review the current organization membership.'
      } else {
        error = 'Removal could not be confirmed. Retrying checks the same request.'
      }
    } finally { if (!signal.aborted) busy = false }
  }
</script>

<PageHeader title="Organization membership" />
{#if addError}<Status kind="error">{addError}</Status>{/if}
{#if addition}
  <section class="fp-panel">
    <h2>Add a member</h2>
    <form class="fp-form" onsubmit={add}>
      <label>Account ID to add
        <input bind:value={newMember} maxlength="36" required
          pattern={'[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'}>
      </label>
      <Button type="submit" primary disabled={busy}>Add membership</Button>
    </form>
  </section>
{/if}
{#if error && !opened && (!addition || !removalDenied)}<Status kind="error">{error}</Status>{/if}
{#if message}<Status kind="success">{message}</Status>{/if}
{#if catalog}
  <section class="fp-panel">
    <h2 id="organization-members-heading" tabindex="-1">Removable members</h2>
    {#if catalog.removableMembers.length}
      <div class="fp-form">
        <label>Member account ID
          <select aria-label="Member account ID" bind:value={member}>
            <option value="" disabled>Select a member</option>
            {#each catalog.removableMembers as account (account)}
              <option value={account}>{account}</option>
            {/each}
          </select>
        </label>
        <Button disabled={!member || busy} onclick={prepare}>Remove membership</Button>
      </div>
      <p class="fp-hint">Members with group assignments or permission rules require separate review.</p>
    {:else}<Status kind="empty">There are no members eligible for removal.</Status>{/if}
  </section>
{:else if !error}
  <Status kind={organization ? 'loading' : 'empty'}>
    {organization ? 'Loading organization membership…' : 'Select an organization.'}
  </Status>
{/if}

<Dialog bind:open={opened} title="Remove organization membership">
  {#if confirmation}
    <p>Remove account {confirmation.member} from this organization?</p>
    {#if error}<Status kind="error">{error}</Status>{/if}
    <Button primary disabled={busy} onclick={remove}>Confirm membership removal</Button>
  {/if}
</Dialog>
