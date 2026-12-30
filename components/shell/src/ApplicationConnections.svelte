<script lang="ts">
  import {ApiError, connections, type Connection} from '../../sdk-typescript/src/index'
  import Button from '../../design-system/src/Button.svelte'
  import Dialog from '../../design-system/src/Dialog.svelte'
  import PageHeader from '../../design-system/src/PageHeader.svelte'
  import Status from '../../design-system/src/Status.svelte'
  import Table from '../../design-system/src/Table.svelte'
  import {confirmedWrite, UnconfirmedWrite} from './confirmed-write'
  import {directionTexts, refusalText, stateText, withdrawalText} from './connection-text'

  let {organization}: {organization: string} = $props()
  let items = $state<Connection[]>()
  let error = $state('')
  let message = $state('')
  let busy = $state(false)
  let opened = $state(false)
  // What the administrator reviews: exactly the revision that is shown.
  let review = $state.raw<{item: Connection; confirming: boolean; open: boolean}>()
  let scope: AbortController

  const requests = $derived(items?.filter(item => item.grant.state === 'requested') ?? [])
  const grants = $derived(items?.filter(item => item.grant.state !== 'requested') ?? [])
  // Two applications can have the same name.
  const named = (name: string, id: string) => name === id ? id : `${name} (${id})`
  const at = (time: string) => new Date(time).toLocaleString()

  async function load(org: string, signal: AbortSignal) {
    try {
      const current = await connections.list(org, signal)
      if (!signal.aborted) items = current
    } catch (failure) {
      if (signal.aborted) return
      items = undefined
      error = failure instanceof ApiError && failure.status === 403
        ? 'You do not have permission to manage connections between applications. An operator grants it separately.'
        : 'The connections could not be loaded.'
    }
  }

  $effect(() => {
    const org = organization
    const controller = new AbortController()
    scope = controller
    error = ''
    if (org) void load(org, controller.signal)
    return () => controller.abort()
  })

  function show(item: Connection, confirming: boolean) {
    if (busy) return
    review = {item, confirming, open: false}
    error = ''
    message = ''
    opened = true
  }

  async function decide() {
    const chosen = review
    if (busy || !chosen) return
    const {item, confirming} = chosen
    const org = organization
    const signal = scope.signal
    busy = true
    error = ''
    try {
      const change = confirming ? connections.confirm : connections.withdraw
      await confirmedWrite(() => change(org, item.grant, signal), signal, {unanswered: true, open: chosen.open})
      if (signal.aborted) return
      opened = false
      await load(org, signal)
      const [from, to] = [named(item.consumerName, item.grant.consumer), named(item.providerName, item.grant.provider)]
      if (!signal.aborted && items) message = confirming ? `${from} is connected to ${to}.`
        : item.grant.state === 'requested' ? `The request to connect ${from} to ${to} is rejected.` : `The connection from ${from} to ${to} is withdrawn.`
    } catch (failure) {
      if (signal.aborted) return
      if (failure instanceof UnconfirmedWrite) {
        review = {...chosen, open: true}
        error = 'The change could not be confirmed. Try again to check the same change.'
      } else {
        opened = false
        await load(org, signal)
        if (!signal.aborted && items) error = failure instanceof ApiError ? refusalText(failure.status, failure.code, confirming)
          : 'The change was refused. Review the current state.'
      }
    } finally { if (!signal.aborted) busy = false }
  }
</script>

{#snippet application(name: string, id: string)}
  <!-- Two applications can have the same name. The ID tells them apart. -->
  {name}{#if name !== id}<br><code>{id}</code>{/if}
{/snippet}

{#snippet destination(item: Connection)}
  {#if item.destinationLabel}{item.destinationLabel}<br>{:else}<span class="fp-hint">Name not available to you</span><br>{/if}
  <code>{item.grant.destinationId}</code>
{/snippet}

{#snippet scopeOf(item: Connection)}
  {#each directionTexts(item.grant, item.consumerName, item.providerName) as text (text)}<p>{text}</p>{/each}
  <p>Service <code>{item.grant.interface}</code>, version {item.grant.major}</p>
{/snippet}

<PageHeader title="Connections between applications" description="Some applications work together on their own, also when nobody is signed in. You decide which application may reach which other one, and which place in it." />
{#if error && !opened}<Status kind="error">{error}</Status>{/if}
{#if message}<Status kind="success">{message}</Status>{/if}
{#if items}
  <section class="fp-panel" aria-label="Requests">
    <h2>Requests</h2>
    <p>Somebody set up these connections in an application. Nothing is exchanged until you confirm. The destination is a place in the receiving application, such as a queue.</p>
    {#if requests.length}
      <Table caption="Requested connections" columns={['From', 'To', 'Destination', 'Allows', 'Requested', 'Actions']} rows={requests}
        key={item => item.grant.grantId}>
        {#snippet row(item)}
          <th scope="row">{@render application(item.consumerName, item.grant.consumer)}</th>
          <td>{@render application(item.providerName, item.grant.provider)}</td>
          <td>{@render destination(item)}</td>
          <td>{@render scopeOf(item)}</td>
          <td>{at(item.grant.createdAt)}<br>by <code>{item.grant.createdBy}</code>
            {#if item.grant.expiresAt}<br>Ends {at(item.grant.expiresAt)}{/if}</td>
          <td class="fp-actions">
            <Button disabled={busy} aria-label={`Review the connection from ${item.consumerName} to ${item.providerName}`} onclick={() => show(item, true)}>Review</Button>
            <Button disabled={busy} aria-label={`Reject the connection from ${item.consumerName} to ${item.providerName}`} onclick={() => show(item, false)}>Reject</Button>
          </td>
        {/snippet}
      </Table>
    {:else}<Status kind="empty">No application is waiting for a connection.</Status>{/if}
  </section>
  <section class="fp-panel" aria-label="Connections">
    <h2>Connections</h2>
    {#if grants.length}
      <Table caption="Confirmed connections" columns={['From', 'To', 'Destination', 'Allows', 'State', 'Actions']} rows={grants}
        key={item => item.grant.grantId}>
        {#snippet row(item)}
          <th scope="row">{@render application(item.consumerName, item.grant.consumer)}</th>
          <td>{@render application(item.providerName, item.grant.provider)}</td>
          <td>{@render destination(item)}</td>
          <td>{@render scopeOf(item)}</td>
          <td><p>{stateText(item.grant)}</p>
            {#if item.grant.confirmedAt}<p>Since {at(item.grant.confirmedAt)}</p>{/if}
            {#if item.grant.lastSuccessAt}<p>Last call {at(item.grant.lastSuccessAt)}</p>{/if}
            {#if item.grant.lastFailureAt}<p>Last failure {at(item.grant.lastFailureAt)}{#if item.grant.lastFailureCode}, <code>{item.grant.lastFailureCode}</code>{/if}</p>{/if}</td>
          <td>{#if item.grant.state !== 'withdrawn'}
            <Button disabled={busy} aria-label={`Withdraw the connection from ${item.consumerName} to ${item.providerName}`} onclick={() => show(item, false)}>Withdraw</Button>{/if}</td>
        {/snippet}
      </Table>
    {:else}<Status kind="empty">No connection is confirmed.</Status>{/if}
  </section>
{:else if !error}
  <Status kind={organization ? 'loading' : 'empty'}>{organization ? 'Loading connections…' : 'Select an organization.'}</Status>
{/if}

<Dialog bind:open={opened} title={!review?.confirming ? (review?.item.grant.state === 'requested' ? 'Reject connection' : 'Withdraw connection') : 'Confirm connection'}>
  {#if review}
    {@const item = review.item}
    <dl class="fp-form">
      <div><dt>From</dt><dd>{@render application(item.consumerName, item.grant.consumer)}</dd></div>
      <div><dt>To</dt><dd>{@render application(item.providerName, item.grant.provider)}</dd></div>
      <div><dt>Destination</dt><dd>{@render destination(item)}</dd></div>
      <div><dt>Allows</dt><dd>{@render scopeOf(item)}</dd></div>
    </dl>
    {#if review.confirming}
      <p>The applications then do this by themselves, for the organization and not for a single person. People who can open this destination in {item.providerName} may see what arrives there. The connection stays until somebody withdraws it, also when your account is removed.</p>
    {:else}
      <p>{withdrawalText(item.grant, item.consumerName, item.providerName)}</p>
      {#if item.grant.state !== 'requested'}<p>You cannot undo this. A new connection has to be set up in {item.consumerName} and confirmed here.</p>{/if}
    {/if}
    {#if error}<Status kind="error">{error}</Status>{/if}
    <div class="fp-actions"><Button primary disabled={busy} onclick={decide}>
      {review.open ? 'Try again' : review.confirming ? 'Confirm connection' : item.grant.state === 'requested' ? 'Reject request' : 'Withdraw connection'}</Button></div>
  {/if}
</Dialog>

<style>
  code { overflow-wrap: anywhere; }
  td p, dd p { margin: 0 0 .25rem; }
  dt { font-weight: 650; }
  dd { margin: 0; }
</style>
