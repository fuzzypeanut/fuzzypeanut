<script lang="ts">
  import {administration, ApiError, type PermissionCatalog} from '../../sdk-typescript/src/index'
  import PageHeader from '../../design-system/src/PageHeader.svelte'
  import Status from '../../design-system/src/Status.svelte'
  import Table from '../../design-system/src/Table.svelte'
  import {permissionIndex, permissionLabel, platformPermission} from './permissions'

  let {organization}: {organization: string} = $props()
  let groups = $state<string[]>()
  let selected = $state('')
  let rules = $state<{action: string; effect: string}[]>()
  let installed = $state<PermissionCatalog>()
  let namesMissing = $state(false)
  const index = $derived(permissionIndex(installed))
  // One table for each installed plugin, then the platform, then what neither defines.
  const tables = $derived.by(() => {
    const listed = rules ?? []
    const other = listed.filter(rule => !index.has(rule.action))
    return [...(installed?.plugins ?? []).map(plugin => ({id: plugin.pluginId,
      caption: plugin.state === 'disabled' ? `${plugin.name} (disabled)` : plugin.name,
      rows: listed.filter(rule => index.get(rule.action)?.plugin.pluginId === plugin.pluginId)})),
      {id: 'platform', caption: 'Platform', rows: other.filter(rule => platformPermission(rule.action))},
      {id: 'other', caption: installed ? 'Not part of an installed application' : 'Applications',
        rows: other.filter(rule => !platformPermission(rule.action))}].filter(table => table.rows.length)
  })
  let catalogError = $state('')
  let rulesError = $state('')

  function errorMessage(failure: unknown) {
    if (failure instanceof ApiError && failure.status === 403) return 'You do not have permission to review group rules.'
    if (failure instanceof ApiError && failure.status === 404) return 'This group is no longer available.'
    return 'Group permissions could not be loaded.'
  }

  $effect(() => {
    const org = organization
    if (!org) return
    const controller = new AbortController()
    void administration.permissionGroups(org, controller.signal).then(result => {
      if (!controller.signal.aborted) groups = result.groups
    }).catch(failure => {
      if (!controller.signal.aborted) catalogError = errorMessage(failure)
    })
    // Without the Registry the page still shows the rules, with their IDs.
    void administration.groupPermissionCatalog(org, controller.signal).then(result => {
      if (!controller.signal.aborted) installed = result
    }).catch(() => { if (!controller.signal.aborted) namesMissing = true })
    return () => controller.abort()
  })

  $effect(() => {
    const org = organization
    const group = selected
    rules = undefined
    rulesError = ''
    if (!org || !group) return
    const controller = new AbortController()
    void administration.groupPermissions(org, group, controller.signal).then(result => {
      if (!controller.signal.aborted) rules = [
        ...[...new Set([...result.allow, ...result.access.map(item => item.action)])].sort()
          .map(action => ({action, effect: 'Allow'})),
        ...result.deny.map(action => ({action, effect: 'Deny'}))
      ]
    }).catch(failure => {
      if (!controller.signal.aborted) rulesError = errorMessage(failure)
    })
    return () => controller.abort()
  })
</script>

<PageHeader title="Group permissions" description="Review what a group lets its members do." />
{#if catalogError}
  <Status kind="error">{catalogError}</Status>
{:else if !organization}
  <Status kind="empty">Select an organization to review group permissions.</Status>
{:else if !groups}
  <Status kind="loading">Loading groups…</Status>
{:else if groups.length === 0}
  <Status kind="empty">This organization has no groups.</Status>
{:else}
  <section class="fp-panel">
    <label>Group to review
      <select bind:value={selected}>
        <option value="">Select a group</option>
        {#each groups as group (group)}<option value={group}>{group}</option>{/each}
      </select>
    </label>
  </section>
  {#if rulesError}
    <Status kind="error">{rulesError}</Status>
  {:else if selected}
    {#if !rules}
      <Status kind="loading">Loading group rules…</Status>
    {:else if rules.length}
      {#if namesMissing}<Status kind="info">The names of the permissions are unavailable.</Status>{/if}
      {#each tables as table (table.id)}
        <Table caption={table.caption} columns={['Permission', 'Effect']} rows={table.rows} key={rule => `${rule.effect} ${rule.action}`}>
          {#snippet row(rule)}
            {@const known = index.get(rule.action)?.permission}
            <th scope="row">{#if known}{permissionLabel(known)}{#if known.name}<br><small>{known.description}</small>{/if}
              <details><summary>Technical information</summary><p><code>{rule.action}</code></p></details>
              {:else}<code>{rule.action}</code>{/if}</th><td>{rule.effect}</td>
          {/snippet}
        </Table>
      {/each}
    {:else}
      <Status kind="empty">This group gives no permissions.</Status>
    {/if}
  {/if}
{/if}
