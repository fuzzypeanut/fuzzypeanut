<script lang="ts">
  import {onDestroy} from 'svelte'
  import {administration, ApiError, type ApplicationAccessCatalog, type ApplicationAccessChange} from '../../sdk-typescript/src/index'
  import Button from '../../design-system/src/Button.svelte'
  import Dialog from '../../design-system/src/Dialog.svelte'
  import PageHeader from '../../design-system/src/PageHeader.svelte'
  import Status from '../../design-system/src/Status.svelte'

  let {organization}: {organization: string} = $props()
  let catalog = $state<ApplicationAccessCatalog>()
  let acknowledged = $state(false)
  let member = $state('')
  let role = $state('')
  let action = $state('')
  let owner = $state('')
  let type = $state('')
  let id = $state('')
  let version = $state('1.0.0')
  let kind = $state<'role'|'grant'|'rule'>('role')
  let roleEffect = $state<'allow'|'deny'>('allow')
  let assigned = $state(true)
  let open = $state(false)
  let busy = $state(false)
  let error = $state('')
  let message = $state('')
  let pending = $state<{change:ApplicationAccessChange; revision:number; requestId:string}>()
  const scope = new AbortController()
  onDestroy(() => scope.abort())

  async function load(org: string) {
    try {
      const result = await administration.applicationAccess(org,scope.signal)
      if (!scope.signal.aborted) catalog = result
    } catch (failure) {
      if (scope.signal.aborted) return
      catalog = undefined
      error = failure instanceof ApiError && failure.status === 403
        ? 'You do not have permission to manage application access in this organization.'
        : 'Application access could not be loaded.'
    }
  }

  $effect(() => { if (organization) void load(organization) })

  function prepare(event: SubmitEvent) {
    event.preventDefault()
    if (!catalog || busy) return
    const memberId = member.trim()
    let change: ApplicationAccessChange
    switch (kind) {
      case 'role': change = {kind,memberId,groupId:role,assigned}; break
      case 'rule': change = {kind,groupId:role,action,effect:roleEffect,assigned}; break
      case 'grant': change = {kind,memberId,action,assigned,
        resource:{organizationId:organization,owner,type,id,capabilityVersion:version}}; break
    }
    pending = {change,revision:catalog.revision,requestId:crypto.randomUUID()}
    acknowledged = false
    error = ''
    message = ''
    open = true
  }

  const affectsHolders = $derived(pending?.change.kind === 'rule' && !!catalog?.assignedRoles?.includes(pending.change.groupId))

  async function save() {
    if (!pending || busy || (affectsHolders && !acknowledged)) return
    busy = true
    error = ''
    try {
      await administration.changeApplicationAccess(organization,pending.change,pending.revision,pending.requestId,scope.signal)
      if (scope.signal.aborted) return
      message = pending.change.kind === 'role' ? 'Role assignment updated.'
        : pending.change.kind === 'rule' ? 'Role rule updated.' : 'Resource entitlement updated.'
      open = false
      pending = undefined
      await load(organization)
    } catch (failure) {
      if (scope.signal.aborted) return
      if (failure instanceof ApiError && [400,401,403,409].includes(failure.status)) {
        open = false
        pending = undefined
        error = failure.status === 403
          ? 'The requested access change is outside your authority.'
          : 'The change was rejected. Check the member, access details and current policy.'
        await load(organization)
      } else {
        error = 'The change could not be confirmed. Retrying checks the same request.'
      }
    } finally { busy = false }
  }
</script>

<PageHeader title="Application access" />
{#if error && !open}<Status kind="error">{error}</Status>{/if}
{#if message}<Status kind="success">{message}</Status>{/if}
{#if catalog}
  <section class="fp-panel">
    <form class="fp-form" onsubmit={prepare}>
      <label>Access type
        <select aria-label="Access type" bind:value={kind} onchange={() => { role = ''; assigned = true }}>
          <option value="role">Application role</option><option value="grant">Resource entitlement</option>
          {#if catalog.editableRoles?.length}<option value="rule">Role definition</option>{/if}
        </select>
      </label>
      {#if kind !== 'rule'}
      <label>Member account ID
        <input bind:value={member} maxlength="36" required
          pattern={'[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'}>
      </label>
      {/if}
      {#if kind !== 'grant'}
        <label>Application role
          <select aria-label="Application role" bind:value={role} required>
            <option value="">Select a role</option>
            {#each (kind === 'rule' ? catalog.editableRoles ?? [] : catalog.roles) as item (item)}
              <option value={item}>{kind === 'rule' && catalog.assignedRoles?.includes(item) ? `${item} (assigned)` : item}</option>
            {/each}
          </select>
        </label>
      {/if}
      {#if kind !== 'role'}
        <label>Permission <input bind:value={action} maxlength="128" required></label>
      {/if}
      {#if kind === 'grant'}
        <label>Resource owner <input bind:value={owner} maxlength="128" required></label>
        <label>Resource type <input bind:value={type} maxlength="128" required></label>
        <label>Resource ID <input bind:value={id} maxlength="256" required></label>
        <label>Capability version <input bind:value={version} maxlength="128" required></label>
      {/if}
      {#if kind === 'rule'}
        <label>Effect
          <select aria-label="Effect" bind:value={roleEffect}><option value="allow">Allow</option><option value="deny">Deny</option></select>
        </label>
      {/if}
      <label>Change
        <select aria-label="Change" bind:value={assigned}>
          <option value={true}>{kind === 'rule' ? 'Add rule' : 'Grant access'}</option>
          <option value={false}>{kind === 'rule' ? 'Remove rule' : 'Withdraw access'}</option>
        </select>
      </label>
      <Button type="submit" primary disabled={busy}>Review access change</Button>
    </form>
  </section>
{:else if !error}
  <Status kind={organization ? 'loading' : 'empty'}>
    {organization ? 'Loading application access…' : 'Select an organization.'}
  </Status>
{/if}

<Dialog bind:open title="Confirm application access change">
  {#if pending}
    {#if pending.change.kind === 'rule'}
      <p>{pending.change.assigned ? 'Add' : 'Remove'} the {pending.change.effect} rule
        for {pending.change.action} on {pending.change.groupId}.</p>
    {:else}<p>
      {pending.change.assigned ? 'Grant' : 'Withdraw'}
      {pending.change.kind === 'role' ? pending.change.groupId : pending.change.action}
      {pending.change.assigned ? 'for' : 'from'} member {pending.change.memberId}.
    </p>{/if}
    {#if pending.change.kind === 'grant'}
      <p>{pending.change.resource.owner} · {pending.change.resource.type} · {pending.change.resource.id} · {pending.change.resource.capabilityVersion}</p>
    {/if}
    {#if affectsHolders && pending.change.kind === 'rule'}
      <Status kind="info">{pending.change.groupId} is assigned to members. This change applies to every member who holds it as soon as it is saved.</Status>
      <label><input type="checkbox" bind:checked={acknowledged}> I understand this changes access for every member assigned to {pending.change.groupId}</label>
    {/if}
    {#if error}<Status kind="error">{error}</Status>{/if}
    <Button onclick={save} primary disabled={busy || (affectsHolders && !acknowledged)}>Confirm access change</Button>
  {/if}
</Dialog>
