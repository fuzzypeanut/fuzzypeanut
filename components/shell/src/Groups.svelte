<script lang="ts">
  import { administration, ApiError, type AdministrativeGroups } from '../../sdk-typescript/src/index'
  import Button from '../../design-system/src/Button.svelte'
  import Status from '../../design-system/src/Status.svelte'

  import Dialog from '../../design-system/src/Dialog.svelte'
  import Table from '../../design-system/src/Table.svelte'
  import PageHeader from '../../design-system/src/PageHeader.svelte'
  import {readableLabel} from './labels'

  let {organization}: {organization: string} = $props()
  let current = $state<AdministrativeGroups>()
  let busy = $state(false)
  let input = $state('')
  let info = $state('')
  let error = $state('')
  let membershipGroup = $state('')
  let member = $state('')
  let assigning = $state(true)
  let membershipAttempt: {key: string; revision: number; request: string} | undefined
  let removing = $state(false)
  let removal = $state<{group: string; revision: number; id: string}>()
  let attempt: {id: string; group: string; revision: number} | undefined
  let scope: AbortController | undefined

  $effect(() => {
    const org = organization
    const controller = new AbortController()
    scope = controller
    current = undefined
    input = ''
    info = ''
    error = ''
    attempt = undefined
    let timer: ReturnType<typeof setTimeout>
    async function poll() {
      await refresh(org, controller.signal)
      if (!controller.signal.aborted) timer = setTimeout(poll, 2000)
    }
    if (org) void poll()
    return () => { controller.abort(); clearTimeout(timer) }
  })

  async function refresh(org: string, signal: AbortSignal) {
    try {
      const groups = await administration.groups(org, AbortSignal.any([signal, AbortSignal.timeout(1800)]))
      if (!signal.aborted) current = groups
    } catch (failure) {
      if (signal.aborted) return
      current = undefined
      removing = false
      info = ''
      error = failure instanceof ApiError && failure.status === 403
        ? 'You do not have permission to manage groups in this organization.'
        : 'Group permissions or settings could not be verified.'
    }
  }

  async function create(event: SubmitEvent) {
    event.preventDefault()
    const signal = scope?.signal
    if (!current || busy || !signal || signal.aborted) return
    const org = organization
    const group = input
    const revision = current.revision
    if (attempt?.group !== group) {
      attempt = {id: crypto.randomUUID(), group, revision}
    }
    busy = true
    info = ''
    error = ''
    try {
      await administration.createGroup(org, group, attempt.revision, attempt.id)
      if (signal.aborted) return
      input = ''
      attempt = undefined
      info = `Created group ${readableLabel(group)}.`
      await refresh(org, signal)
    } catch (failure) {
      if (signal.aborted) return
      if (failure instanceof ApiError && failure.status === 409) {
        attempt = undefined
        error = 'The group already exists or the policy changed. Review the current groups.'
        await refresh(org, signal)
      } else if (failure instanceof ApiError && [401, 403].includes(failure.status)) {
        attempt = undefined
        current = undefined
        error = 'Your session or permission could not be verified.'
      } else {
        error = 'Creation could not be confirmed. Retrying the same group will check the original request.'
      }
    } finally {
      busy = false
    }
  }
  async function setMembership(event: SubmitEvent) {
    event.preventDefault()
    const signal = scope?.signal
    const org = organization
    const group = membershipGroup
    const account = member.trim()
    const assigned = assigning
    if (!current?.membershipGroups?.includes(group) || !signal || signal.aborted || busy) return
    const key = JSON.stringify([group, account, assigned])
    if (membershipAttempt?.key !== key) {
      membershipAttempt = {key, revision: current.revision, request: crypto.randomUUID()}
    }
    busy = true
    info = ''
    error = ''
    try {
      await administration.setGroupMembership(org, group, account, assigned,
        membershipAttempt.revision, membershipAttempt.request)
      if (signal.aborted) return
      membershipAttempt = undefined
      info = assigned ? 'Added the account to the group.' : 'Removed the account from the group.'
      member = ''
      await refresh(org, signal)
    } catch (failure) {
      if (signal.aborted) return
      if (failure instanceof ApiError && [400, 401, 403, 409].includes(failure.status)) {
        membershipAttempt = undefined
        await refresh(org, signal)
        error = 'The membership change was rejected. Check the account, group and current permissions.'
      } else {
        error = 'The change could not be confirmed. Retrying will check the same request.'
      }
    } finally { busy = false }
  }

  function prepareRemoval(group: string) {
    if (!current?.canRemove || !current.removable?.includes(group)) return
    removal = {group, revision: current.revision, id: crypto.randomUUID()}
    removing = true
  }

  async function confirmRemoval() {
    const signal = scope?.signal
    if (!removal || !signal || signal.aborted || busy) return
    const command = removal
    const org = organization
    busy = true
    error = ''
    info = ''
    try {
      await administration.removeGroup(org, command.group, command.revision, command.id)
      if (signal.aborted) return
      removing = false
      removal = undefined
      info = `Removed group ${readableLabel(command.group)}.`
      await refresh(org, signal)
      document.getElementById('create-group-heading')?.focus()
    } catch (failure) {
      if (signal.aborted) return
      if (failure instanceof ApiError && [401, 403, 409].includes(failure.status)) {
        removing = false
        removal = undefined
        await refresh(org, signal)
        error = 'The group could not be removed. Check the current permissions and group state.'
      } else {
        error = 'Removal could not be confirmed. Retrying will check the same request.'
      }
    } finally { busy = false }
  }
</script>

<PageHeader title="Groups" description="Create and view groups in the selected organization." />
{#if error}<Status kind="error">{error}</Status>{/if}
{#if info}<Status kind="success">{info}</Status>{/if}
{#if current}
  <section class="fp-panel" aria-labelledby="create-group-heading">
    <h2 id="create-group-heading" tabindex="-1">New group</h2>
    <form class="fp-form" onsubmit={create}>
      <div class="fp-form-row">
        <label>Group name <input bind:value={input} maxlength="64" required aria-describedby="group-guidance"
          aria-invalid={input !== '' && !/^[a-z0-9][a-z0-9-]*$/.test(input)}
          pattern={'[a-z0-9][a-z0-9\u005C-]*'}></label>
        <Button type="submit" primary disabled={busy}>{busy ? 'Creating…' : 'Create group'}</Button>
      </div>
    </form>
    <p class="fp-hint" id="group-guidance">Use lowercase letters, numbers and hyphens, starting with a letter or number.</p>
  </section>
  {#if current.membershipGroups?.length}
    <section class="fp-panel" aria-labelledby="membership-heading">
      <h2 id="membership-heading">Group membership</h2>
      <form class="fp-form" onsubmit={setMembership}>
        <label>Group
          <select aria-label="Group" bind:value={membershipGroup} required>
            <option value="" disabled>Select a group</option>
            {#each current.membershipGroups as group (group)}
              <option value={group}>{readableLabel(group)}</option>
            {/each}
          </select>
        </label>
        <label>Organization member account ID
          <input bind:value={member} maxlength="36" required
            pattern={'[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'}>
        </label>
        <label>Membership change
          <select aria-label="Membership change" bind:value={assigning}>
            <option value={true}>Add to group</option>
            <option value={false}>Remove from group</option>
          </select>
        </label>
        <Button type="submit" primary disabled={busy}>Update membership</Button>
      </form>
    </section>
  {/if}
  {#if current.groups.length}
    <Table caption="Organization groups" columns={current.canRemove ? ['Group','Actions'] : ['Group']} rows={current.groups}>
      {#snippet row(group)}
        <th scope="row" title={group}>{readableLabel(group)}</th>
        {#if current?.canRemove}
          <td>
            {#if current.removable?.includes(group)}
              <Button disabled={busy} aria-label={`Remove ${readableLabel(group)}`}
                onclick={() => prepareRemoval(group)}>Remove</Button>
            {:else}
              <span class="fp-subtle">Contains members or permission rules</span>
            {/if}
          </td>
        {/if}
      {/snippet}
    </Table>
  {:else}
    <Status kind="empty">This organization has no groups.</Status>
  {/if}
{:else if !error}
  <Status kind={organization ? 'loading' : 'empty'}>{organization ? 'Loading groups…' : 'Select an organization to view groups.'}</Status>
{/if}

<Dialog bind:open={removing} title="Remove empty group">
  {#if removal}
    <p>Remove {readableLabel(removal.group)} from this organization?</p>
    {#if error}<Status kind="error">{error}</Status>{/if}
    <Button primary disabled={busy} onclick={confirmRemoval}>Confirm removal</Button>
  {/if}
</Dialog>
