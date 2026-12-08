<script lang="ts">
  import {administration, ApiError} from '../../sdk-typescript/src/index'
  import PageHeader from '../../design-system/src/PageHeader.svelte'
  import Status from '../../design-system/src/Status.svelte'
  import Table from '../../design-system/src/Table.svelte'

  let {organization}: {organization: string} = $props()
  let groups = $state<string[]>()
  let selected = $state('')
  let rules = $state<{action: string; effect: string}[]>()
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
        ...result.allow.map(action => ({action, effect: 'Allow'})),
        ...result.deny.map(action => ({action, effect: 'Deny'}))
      ]
    }).catch(failure => {
      if (!controller.signal.aborted) rulesError = errorMessage(failure)
    })
    return () => controller.abort()
  })
</script>

<PageHeader title="Group permissions" description="Review the explicit rules a group contributes to authorization decisions." />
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
      <Table caption="Group rules" columns={['Permission', 'Effect']} rows={rules}>
        {#snippet row(rule)}
          <th scope="row">{rule.action}</th><td>{rule.effect}</td>
        {/snippet}
      </Table>
    {:else}
      <Status kind="empty">This group has no explicit permission rules.</Status>
    {/if}
  {/if}
{/if}
