<script lang="ts">
  import {onDestroy} from 'svelte'
  import {administration, ApiError, type ApplicationAccessCatalog, type ApplicationAccessChange,
    type PermissionCatalog} from '../../sdk-typescript/src/index'
  import Button from '../../design-system/src/Button.svelte'
  import Dialog from '../../design-system/src/Dialog.svelte'
  import PageHeader from '../../design-system/src/PageHeader.svelte'
  import Status from '../../design-system/src/Status.svelte'
  import Table from '../../design-system/src/Table.svelte'
  import {permissionIndex, permissionLabel} from './permissions'

  let {organization}: {organization: string} = $props()
  let catalog = $state<ApplicationAccessCatalog>()
  let installed = $state<PermissionCatalog>()
  // 'group:ID' or 'member:ID'
  let holder = $state('')
  let member = $state('')
  let role = $state('')
  let rule = $state({role: '', action: '', effect: 'allow' as 'allow' | 'deny', assigned: true})
  let assigned = $state(true)
  let acknowledged = $state(false)
  let open = $state(false)
  let busy = $state(false)
  let error = $state('')
  let message = $state('')
  let pending = $state<{change: ApplicationAccessChange; text: string; warning?: string; done: string;
    revision: number; requestId: string}>()
  const scope = new AbortController()
  onDestroy(() => scope.abort())

  async function load(org: string) {
    try {
      // Without the Registry's names, access can still be reviewed and withdrawn.
      const [access, permissions] = await Promise.all([administration.applicationAccess(org, scope.signal),
        administration.accessPermissions(org, scope.signal).catch(() => undefined)])
      if (!scope.signal.aborted) { catalog = access; installed = permissions }
    } catch (failure) {
      if (scope.signal.aborted) return
      catalog = undefined
      error = failure instanceof ApiError && failure.status === 403
        ? 'You do not have permission to manage application access in this organization.'
        : 'Application access could not be loaded.'
    }
  }

  $effect(() => { if (organization) void load(organization) })

  const index = $derived(permissionIndex(installed))
  const members = $derived.by(() => {
    const listed = catalog?.members ?? []
    const names = listed.map(item => item.displayName)
    return listed.map(item => ({...item, label: !item.displayName ? `Account ${item.memberId}`
      : names.indexOf(item.displayName) === names.lastIndexOf(item.displayName) ? item.displayName
        : `${item.displayName} (account ending ${item.memberId.slice(-4)})`}))
      .sort((left, right) => left.label.localeCompare(right.label))
  })
  const memberLabel = (id: string) => members.find(item => item.memberId === id)?.label ?? id
  const selected = $derived.by(() => {
    const [kind, id] = [holder.slice(0, holder.indexOf(':')), holder.slice(holder.indexOf(':') + 1)]
    if (kind === 'group') {
      const group = catalog?.groups?.find(item => item.groupId === id)
      return group && {target: {groupId: id}, label: `the group ${id}`, own: group.own, access: group.access}
    }
    const found = members.find(item => item.memberId === id)
    return found && {target: {memberId: id}, label: found.label, own: false, access: found.access}
  })
  const holds = (action: string, owner: string) =>
    !!selected?.access.some(item => item.action === action && item.owner === owner)
  // Access to something that no installed plugin defines, for example from an application that the operator removed.
  const leftover = $derived([...new Map((selected?.access ?? [])
    .filter(item => index.get(item.action)?.plugin.pluginId !== item.owner)
    .map(item => [`${item.owner} ${item.action}`, item])).values()])

  function ask(change: ApplicationAccessChange, text: string, done: string, warning?: string) {
    if (!catalog || busy) return
    pending = {change, text, done, warning, revision: catalog.revision, requestId: crypto.randomUUID()}
    acknowledged = false
    error = ''
    message = ''
    open = true
  }

  function changeAccess(action: string, owner: string, label: string, routeIds: string[], give: boolean) {
    if (!selected) return
    ask({kind: 'access', ...selected.target, action, owner, ...(give ? {routeIds} : {}), assigned: give},
      give ? `Give ${selected.label} the permission “${label}”?` : `Withdraw the permission “${label}” from ${selected.label}?`,
      give ? 'Access given.' : 'Access withdrawn.',
      !give && selected.own ? 'You are in this group. You lose this access too, unless you have it in another way.' : undefined)
  }

  function assignRole(event: SubmitEvent) {
    event.preventDefault()
    ask({kind: 'role', memberId: member, groupId: role, assigned}, assigned
      ? `Give ${memberLabel(member)} the role ${role}?` : `Withdraw the role ${role} from ${memberLabel(member)}?`,
      'Role assignment updated.')
  }

  function changeRule(event: SubmitEvent) {
    event.preventDefault()
    const {role: group, action, effect, assigned: add} = rule
    const known = index.get(action)
    ask({kind: 'rule', groupId: group, action, effect, assigned: add},
      `${add ? 'Add' : 'Remove'} the ${effect} rule for “${known ? permissionLabel(known.permission) : action}” on ${group}?`,
      'Role rule updated.')
  }

  const affectsHolders = $derived(pending?.change.kind === 'rule' && !!catalog?.assignedRoles?.includes(pending.change.groupId))

  async function save() {
    if (!pending || busy || (affectsHolders && !acknowledged)) return
    busy = true
    error = ''
    try {
      await administration.changeApplicationAccess(organization, pending.change, pending.revision, pending.requestId, scope.signal)
      if (scope.signal.aborted) return
      message = pending.done
      open = false
      pending = undefined
      await load(organization)
    } catch (failure) {
      if (scope.signal.aborted) return
      if (failure instanceof ApiError && [400, 401, 403, 409].includes(failure.status)) {
        open = false
        pending = undefined
        error = failure.status === 403
          ? 'The requested access change is outside your authority. You can give only what you may use yourself.'
          : 'The change was rejected, because the access changed meanwhile. Check the current state.'
        await load(organization)
      } else {
        error = 'The change could not be confirmed. Retrying checks the same request.'
      }
    } finally { busy = false }
  }
</script>

{#snippet permissionOptions()}
  {#each installed?.plugins ?? [] as plugin (plugin.pluginId)}
    <optgroup label={plugin.state === 'disabled' ? `${plugin.name} (disabled)` : plugin.name}>
      {#each plugin.permissions as permission (permission.id)}
        <option value={permission.id}>{permissionLabel(permission)}</option>
      {/each}
    </optgroup>
  {/each}
{/snippet}

<PageHeader title="Application access" description="What each group and member may use. A change applies to the next request." />
{#if error && !open}<Status kind="error">{error}</Status>{/if}
{#if message}<Status kind="success">{message}</Status>{/if}
{#if catalog && !installed}
  <Status kind="error">The names of the installed permissions could not be loaded. You can withdraw access, but not give it.</Status>
{/if}
{#if catalog}
  <section class="fp-panel">
    <h2>Permissions of a group or member</h2>
    <label>Group or member
      <select aria-label="Group or member" bind:value={holder}>
        <option value="">Select a group or member</option>
        <optgroup label="Groups">
          {#each catalog.groups ?? [] as group (group.groupId)}<option value={`group:${group.groupId}`}>{group.groupId}</option>{/each}
        </optgroup>
        <optgroup label="Members">
          {#each members as item (item.memberId)}<option value={`member:${item.memberId}`}>{item.label}</option>{/each}
        </optgroup>
      </select>
    </label>
    {#if (catalog.memberCount ?? 0) > members.length}
      <p>The list shows {members.length} of {catalog.memberCount} members. Use groups to give access to the others.</p>
    {/if}
    {#if selected}
      {#if 'memberId' in selected.target}<p>A member also has the access of each of their groups.</p>{/if}
      {#if installed && !installed.plugins.length}<Status kind="empty">No application is installed in this organization.</Status>{/if}
      {#each installed?.plugins ?? [] as plugin (plugin.pluginId)}
        {#if plugin.permissions.length}
          <Table caption={plugin.state === 'disabled' ? `${plugin.name} (disabled)` : plugin.name}
            columns={['Permission', 'Access', 'Actions']} rows={plugin.permissions} key={permission => permission.id}>
            {#snippet row(permission)}
              {@const label = permissionLabel(permission)}
              {@const held = holds(permission.id, plugin.pluginId)}
              <th scope="row">{label}{#if permission.name}<br><small>{permission.description}</small>{/if}
                <details><summary>Technical information</summary><p><code>{permission.id}</code></p></details></th>
              <td>{held ? 'Yes' : 'No'}</td>
              <td>
                {#if held}
                  <Button aria-label={`Withdraw ${label}`} disabled={busy}
                    onclick={() => changeAccess(permission.id, plugin.pluginId, label, permission.routes, false)}>Withdraw</Button>
                {:else if permission.routes.length}
                  <Button aria-label={`Give ${label}`} disabled={busy}
                    onclick={() => changeAccess(permission.id, plugin.pluginId, label, permission.routes, true)}>Give</Button>
                {/if}
              </td>
            {/snippet}
          </Table>
        {/if}
      {/each}
      {#if leftover.length}
        <Table caption={installed ? 'Not part of an installed application' : 'Access'} columns={['Permission', 'Actions']} rows={leftover}
          key={item => `${item.owner} ${item.action}`}>
          {#snippet row(item)}
            <th scope="row"><code>{item.action}</code></th>
            <td><Button aria-label={`Withdraw ${item.action}`} disabled={busy}
              onclick={() => changeAccess(item.action, item.owner, item.action, [], false)}>Withdraw</Button></td>
          {/snippet}
        </Table>
      {/if}
    {/if}
  </section>
  {#if catalog.roles.length}
    <section class="fp-panel">
      <h2>Role of a member</h2>
      <form class="fp-form" onsubmit={assignRole}>
        <label>Member
          <select aria-label="Member" bind:value={member} required>
            <option value="">Select a member</option>
            {#each members as item (item.memberId)}<option value={item.memberId}>{item.label}</option>{/each}
          </select>
        </label>
        <label>Application role
          <select aria-label="Application role" bind:value={role} required>
            <option value="">Select a role</option>
            {#each catalog.roles as item (item)}<option value={item}>{item}</option>{/each}
          </select>
        </label>
        <label>Change
          <select aria-label="Role change" bind:value={assigned}>
            <option value={true}>Give the role</option><option value={false}>Withdraw the role</option>
          </select>
        </label>
        <Button type="submit" disabled={busy}>Review role change</Button>
      </form>
    </section>
  {/if}
  {#if catalog.editableRoles?.length}
    <section class="fp-panel">
      <h2>Rules of a role</h2>
      <form class="fp-form" onsubmit={changeRule}>
        <label>Role
          <select aria-label="Role to change" bind:value={rule.role} required>
            <option value="">Select a role</option>
            {#each catalog.editableRoles as item (item)}
              <option value={item}>{catalog.assignedRoles?.includes(item) ? `${item} (assigned)` : item}</option>
            {/each}
          </select>
        </label>
        <label>Permission
          <select aria-label="Permission" bind:value={rule.action} required>
            <option value="">Select a permission</option>{@render permissionOptions()}
          </select>
        </label>
        <label>Effect
          <select aria-label="Effect" bind:value={rule.effect}><option value="allow">Allow</option><option value="deny">Deny</option></select>
        </label>
        <label>Change
          <select aria-label="Rule change" bind:value={rule.assigned}>
            <option value={true}>Add rule</option><option value={false}>Remove rule</option>
          </select>
        </label>
        <Button type="submit" disabled={busy}>Review rule change</Button>
      </form>
    </section>
  {/if}
{:else if !error}
  <Status kind={organization ? 'loading' : 'empty'}>
    {organization ? 'Loading application access…' : 'Select an organization.'}
  </Status>
{/if}

<Dialog bind:open title="Confirm application access change">
  {#if pending}
    <p>{pending.text}</p>
    {#if pending.warning}<Status kind="info">{pending.warning}</Status>{/if}
    {#if affectsHolders && pending.change.kind === 'rule'}
      <Status kind="info">{pending.change.groupId} is assigned to members. This change applies to every member who holds it as soon as it is saved.</Status>
      <label><input type="checkbox" bind:checked={acknowledged}> I understand this changes access for every member assigned to {pending.change.groupId}</label>
    {/if}
    {#if error}<Status kind="error">{error}</Status>{/if}
    <Button onclick={save} primary disabled={busy || (affectsHolders && !acknowledged)}>Confirm access change</Button>
  {/if}
</Dialog>

<style>
  code { overflow-wrap: anywhere; }
</style>
