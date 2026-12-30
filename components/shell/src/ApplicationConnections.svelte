<script lang="ts">
  import {tick, untrack} from 'svelte'
  import {ApiError, connections, type Connection} from '../../sdk-typescript/src/index'
  import Button from '../../design-system/src/Button.svelte'
  import Dialog from '../../design-system/src/Dialog.svelte'
  import PageHeader from '../../design-system/src/PageHeader.svelte'
  import Status from '../../design-system/src/Status.svelte'
  import {confirmedWrite, UnconfirmedWrite} from './confirmed-write'
  import {directionTexts, refusalText, stateText, withdrawalText} from './connection-text'

  let {organization, organizationName, actor}: {organization: string; organizationName: string; actor?: string} = $props()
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
  const base = ({consumerName, providerName, destinationLabel, grant}: Connection) =>
    `${consumerName} to ${providerName}, place ${destinationLabel ?? grant.destinationId}`
  /** Names a connection for a button. IDs and time come in when another one would read the same. */
  function called(item: Connection): string {
    if (items?.filter(other => base(other) === base(item)).length === 1) return base(item)
    const {consumer, provider, destinationId, createdAt} = item.grant
    return `${named(item.consumerName, consumer)} to ${named(item.providerName, provider)}, place ${named(item.destinationLabel ?? destinationId, destinationId)}, requested ${at(createdAt)}`
  }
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

  /** The pressed button is gone or shows something else now. */
  async function toHeading() {
    await tick()
    document.getElementById('connections-heading')?.focus()
  }

  // Nobody asks again after the dialog of an unconfirmed change was closed, so the list has to tell what happened.
  $effect(() => {
    if (opened || busy || !review?.open) return
    review = undefined
    error = 'It is not known whether the change was made. The list shows the current state.'
    untrack(() => void load(organization, scope.signal).then(toHeading))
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
      if (signal.aborted) return
      const [from, to] = [named(item.consumerName, item.grant.consumer), named(item.providerName, item.grant.provider)]
      if (items) message = confirming ? `${from} is connected to ${to}.`
        : item.grant.state === 'requested' ? `The request to connect ${from} to ${to} is rejected.` : `The connection from ${from} to ${to} is withdrawn.`
      await toHeading()
    } catch (failure) {
      if (signal.aborted) return
      if (failure instanceof UnconfirmedWrite) {
        review = {...chosen, open: true}
        if (opened) error = 'The change could not be confirmed. Try again to check the same change.'
      } else {
        opened = false
        await load(org, signal)
        if (!signal.aborted && items) error = failure instanceof ApiError ? refusalText(failure.status, failure.code, confirming)
          : 'The change was refused. Review the current state.'
        if (!signal.aborted) await toHeading()
      }
    } finally { if (!signal.aborted) busy = false }
  }
</script>

{#snippet application(name: string, id: string)}
  <!-- Two applications can have the same name. The ID tells them apart. -->
  {name}{#if name !== id}<br><code>{id}</code>{/if}
{/snippet}

{#snippet facts(item: Connection)}
  <div><dt>From</dt><dd>{@render application(item.consumerName, item.grant.consumer)}</dd></div>
  <div><dt>To</dt><dd>{@render application(item.providerName, item.grant.provider)}</dd></div>
  <div><dt>Place in {item.providerName}</dt><dd>
    {#if item.destinationLabel}{item.destinationLabel}{:else}<span class="fp-hint">Name not available to you</span>{/if}<br>
    <code>{item.grant.destinationId}</code></dd></div>
  <div><dt>Allows</dt><dd>
    {#each directionTexts(item.grant, item.consumerName, item.providerName) as text (text)}<p>{text}</p>{/each}
    <p class="fp-hint">Technical detail: <code>{item.grant.interface}</code>, version {item.grant.major}</p></dd></div>
{/snippet}

{#snippet requester({grant, requesterName}: Connection)}
  <p>{at(grant.createdAt)} by {grant.createdBy === actor ? 'you' : requesterName ?? 'another account'}</p>
  {#if grant.createdBy !== actor}<p class="fp-hint">Account ID: <code>{grant.createdBy}</code></p>{/if}
{/snippet}

{#snippet entry(item: Connection)}
  {@const {grant} = item}
  <li>
    <h4>{item.consumerName} to {item.providerName}{#if item.destinationLabel}, {item.destinationLabel}{/if}</h4>
    <dl>
      {@render facts(item)}
      <div><dt>State</dt><dd>
        <p>{stateText(grant)}</p>
        {#if grant.confirmedAt}<p>Confirmed {at(grant.confirmedAt)}</p>{/if}
        {#if grant.lastSuccessAt}<p>Last successful call {at(grant.lastSuccessAt)}</p>{/if}
        {#if grant.lastFailureAt}<p>A call failed {at(grant.lastFailureAt)}.{#if grant.lastFailureCode}
          <br><span class="fp-hint">Technical detail: <code>{grant.lastFailureCode}</code></span>{/if}</p>{/if}</dd></div>
      <div><dt>Requested</dt><dd>
        {@render requester(item)}
        {#if grant.state === 'requested' && grant.expiresAt}<p>The request expires {at(grant.expiresAt)}.</p>{/if}</dd></div>
    </dl>
    {#if grant.state !== 'withdrawn'}
      <div class="fp-actions">
        {#if grant.state === 'requested'}
          <Button disabled={busy} aria-label={`Review the connection from ${called(item)}`} onclick={() => show(item, true)}>Review</Button>
          <Button disabled={busy} aria-label={`Reject request for the connection from ${called(item)}`} onclick={() => show(item, false)}>Reject request</Button>
        {:else}
          <Button variant="destructive" disabled={busy} aria-label={`Withdraw the connection from ${called(item)}`} onclick={() => show(item, false)}>Withdraw</Button>
        {/if}
      </div>
    {/if}
  </li>
{/snippet}

<PageHeader title="Connections between applications" description={`Some applications work together on their own, also when nobody is signed in. You decide which application may reach which other one in the organization ${organizationName}.`} />
{#if error && !opened}<Status kind="error">{error}</Status>{/if}
<!-- This region stays, because many screen readers skip one that arrives together with its text. -->
<div role="status">{#if message}<div class="fp-status" data-kind="success">{message}</div>{/if}</div>
{#if organization}<h2 id="connections-heading" class="list-heading" tabindex="-1">Requests and connections</h2>{/if}
{#if items}
  <section class="fp-panel" aria-label="Requests">
    <h3>Requests</h3>
    <p>Somebody set up these connections in an application. Nothing is exchanged until you confirm.</p>
    {#if requests.length}<ul>{#each requests as item (item.grant.grantId)}{@render entry(item)}{/each}</ul>
    {:else}<Status kind="empty">No application is waiting for a connection.</Status>{/if}
  </section>
  <section class="fp-panel" aria-label="Connections">
    <h3>Connections</h3>
    {#if grants.length}<ul>{#each grants as item (item.grant.grantId)}{@render entry(item)}{/each}</ul>
    {:else}<Status kind="empty">There is no connection yet.</Status>{/if}
  </section>
{:else if !error}
  <Status kind={organization ? 'loading' : 'empty'}>{organization ? 'Loading connections…' : 'Select an organization.'}</Status>
{/if}

<Dialog bind:open={opened} focusHeading describedBy="connection-effect"
  title={review?.confirming ? 'Confirm connection' : review?.item.grant.state === 'requested' ? 'Reject request' : 'Withdraw connection'}>
  {#if review}
    {@const item = review.item}
    {@const requested = item.grant.state === 'requested'}
    <dl>{@render facts(item)}<div><dt>Requested</dt><dd>{@render requester(item)}</dd></div></dl>
    <div id="connection-effect">
      <p>This applies to the organization {organizationName}.</p>
      {#if review.confirming}
        <p>From then on this happens automatically, also when nobody is signed in. It does not depend on what a single person may see. People who can open this place in {item.providerName} may see what arrives there.</p>
        <p>The connection stays until somebody withdraws it, also when your account is removed.</p>
      {:else}
        <p>{withdrawalText(item.grant, item.consumerName, item.providerName)}</p>
        {#if !requested}<p>You cannot undo this. A new connection has to be set up in {item.consumerName} and confirmed here.</p>{/if}
      {/if}
    </div>
    {#if error && opened}<Status kind="error">{error}</Status>{/if}
    <!-- Not disabled while the change runs, because the button would lose the focus. A second press does nothing. -->
    <div class="fp-actions"><Button variant={review.confirming || requested ? 'primary' : 'destructive'} aria-disabled={busy} onclick={decide}>
      {review.open ? 'Try again' : review.confirming ? 'Confirm connection' : requested ? 'Reject request' : 'Withdraw connection'}</Button></div>
  {/if}
</Dialog>

<style>
  .list-heading { font-size: 1.1rem; }
  ul { list-style: none; margin: 0; padding: 0; display: grid; gap: .75rem; }
  li { border: 1px solid var(--divider); border-radius: var(--radius); padding: .75rem .85rem; }
  li h4 { margin: 0 0 .5rem; overflow-wrap: anywhere; }
  code { overflow-wrap: anywhere; }
  dl { display: grid; gap: .5rem; margin: 0 0 .75rem; }
  dl > div { display: flex; flex-wrap: wrap; gap: 0 1rem; }
  dt { font-weight: 650; flex: 0 0 11rem; overflow-wrap: anywhere; }
  dd { margin: 0; flex: 1 1 14rem; min-inline-size: 0; overflow-wrap: anywhere; }
  dd p { margin: 0 0 .25rem; }
</style>
