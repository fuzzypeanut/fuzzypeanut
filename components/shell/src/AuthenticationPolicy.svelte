<script lang="ts">
  import {onDestroy} from 'svelte'
  import core from '../../../contracts/settings/core-appearance-v1.json'
  import {administration, ApiError, type AuthenticationPolicy} from '../../sdk-typescript/src/index'
  import Button from '../../design-system/src/Button.svelte'
  import Dialog from '../../design-system/src/Dialog.svelte'
  import ProviderTests from './ProviderTests.svelte'
  import Status from '../../design-system/src/Status.svelte'

  // testProviders: the enabled configured adapters to test here when provider administration is unavailable.
  let {organization,testProviders=[],providerAdministration,server=false,single=false,onchanged}:
    {organization:string; testProviders?:string[]; providerAdministration?:boolean; server?:boolean; single?:boolean; onchanged?:()=>void} = $props()
  const subject = $derived(single ? 'workspace' : 'organization')
  const title = $derived(server ? 'Server sign-in' : single ? 'Workspace sign-in' : 'Organization sign-in')
  let current = $state<AuthenticationPolicy>()
  let restricted = $state(false)
  let selected = $state<string[]>([])
  let pending = $state<{restricted:boolean; allowedProviders:string[]; revision:number; requestId:string;
    review?:NonNullable<ApiError['limitConfirmation']>}>()
  let open = $state(false)
  let busy = $state(false)
  let error = $state('')
  let message = $state('')
  const scope = new AbortController()
  onDestroy(() => scope.abort())

  // This summary describes the last saved policy, never an unconfirmed edit.
  function permitted(policy: AuthenticationPolicy) {
    if (!server && (policy.serverRestricted === undefined ||
        (policy.serverRestricted && policy.providers.some(p=>p.serverAllowed === undefined)))) return 'Server policy unavailable'
    return policy.providers.filter(p=>p.enabled && (!policy.restricted || p.allowed)
      && (server || !policy.serverRestricted || p.serverAllowed)).map(p=>p.id).join(', ') || 'None'
  }

  async function load(org: string) {
    try {
      const result = server ? await administration.serverAuthenticationPolicy(org,scope.signal)
        : await administration.authenticationPolicy(org,scope.signal)
      if (scope.signal.aborted) return
      current = result
      restricted = result.restricted
      selected = result.providers.filter(provider=>provider.enabled && (server || provider.serverAllowed !== false)
        && (provider.allowed || provider.id===result.currentProvider))
        .map(provider=>provider.id)
    } catch (failure) {
      if (scope.signal.aborted) return
      current = undefined
      error = failure instanceof ApiError && failure.status === 403
        ? (server ? 'You do not have permission to manage server sign-in policy.'
          : `You do not have permission to manage sign-in policy for this ${subject}.`)
        : title+' policy could not be loaded.'
    }
  }

  $effect(() => { if (organization) void load(organization) })

  function prepare(event: SubmitEvent) {
    event.preventDefault()
    if (!current || busy) return
    pending = {restricted,allowedProviders:restricted ? [...selected] : [],revision:current.revision,requestId:crypto.randomUUID()}
    error = ''
    message = ''
    open = true
  }

  async function save() {
    if (!pending || busy) return
    busy = true
    try {
      const {restricted,allowedProviders,revision,requestId,review} = pending
      if (server) {
        await administration.setServerAuthenticationPolicy(organization,{
          restricted,allowedProviders,confirmation:review?.confirmation
        },revision,requestId,scope.signal)
      } else {
        await administration.setAuthenticationPolicy(organization,{restricted,allowedProviders},revision,requestId,scope.signal)
      }
      if (scope.signal.aborted) return
      open = false
      pending = undefined
      error = ''
      message = title+' policy updated.'
      onchanged?.()
      await load(organization)
    } catch (failure) {
      if (scope.signal.aborted) return
      if (server && pending && failure instanceof ApiError && failure.limitConfirmation) {
        // A policy may have changed since the previous review. Never confirm it automatically.
        pending.review = failure.limitConfirmation
        error = ''
        open = true
      } else if (failure instanceof ApiError && [400,401,403,409].includes(failure.status)) {
        open = false
        pending = undefined
        error = failure.code === 'SIGN_IN_LOCKOUT'
          ? 'This would leave an organization without a sign-in provider. Keep at least one of its enabled providers.'
          : 'The change was rejected. Review the current provider policy.'
        await load(organization)
      } else {
        error = 'The change could not be confirmed. Retrying checks the same request.'
      }
    } finally { busy = false }
  }
</script>

<h2>{title}</h2>
{#if error && !open}<Status kind="error">{error}</Status>{/if}
{#if message}<Status kind="success">{message}</Status>{/if}
{#if current}
  <section class="fp-panel" aria-label={title} data-setting={core.signIn.id}>
    {#if single}
      <p>{server ? 'Set the sign-in providers available across this server.'
        : 'Choose which of the providers allowed by this server people can use in this workspace.'}</p>
    {:else}
      <p>{core.signIn.description}</p>
    {/if}
    {#if !server && current.serverRestricted}
      <p>Server limit · {current.providers.filter(p=>p.enabled && p.serverAllowed).map(p=>p.id).join(', ')}</p>
      {#each current.providers.filter(p=>p.allowed && !p.serverAllowed) as provider (provider.id)}
        <p>{provider.id} is still selected here but excluded by the server.</p>
      {/each}
    {:else if !server && current.serverRestricted === false}
      <p>Server limit · All enabled providers</p>
    {/if}
    <p>Allowed by the saved policy · {permitted(current)}</p>
    <form class="fp-form" onsubmit={prepare}>
      <!-- Keep edits frozen until the write and its authoritative reload both finish. -->
      <label><input type="checkbox" bind:checked={restricted} disabled={busy}>
        {server ? 'Restrict server sign-in to selected providers' : 'Restrict sign-in to selected providers'}</label>
      {#if restricted}
        <fieldset disabled={busy}>
          <legend>{core.signIn.title}</legend>
          {#each current.providers as provider (provider.id)}
            <label>
              <input type="checkbox" value={provider.id} bind:group={selected}
                disabled={!provider.enabled || provider.id===current.currentProvider || (!server && provider.serverAllowed===false)}>
              {provider.id}{provider.id===current.currentProvider ? ' (your current provider)' : !provider.enabled
                ? ' (disabled)' : !server && provider.serverAllowed===false ? ' (excluded by server)' : ''}
            </label>
          {/each}
        </fieldset>
      {/if}
      <Button type="submit" disabled={busy}>{server ? 'Review server sign-in policy' : 'Review sign-in policy'}</Button>
    </form>
  </section>
  {#if !server && !providerAdministration}
    {#each testProviders as providerId (providerId)}
      <section class="fp-panel" aria-label={`Provider ${providerId} tests`}><ProviderTests {organization} {providerId} /></section>
    {/each}
  {/if}
{:else if !error}
  <Status kind={organization ? 'loading' : 'empty'}>{organization ? 'Loading sign-in policy…' : 'Select an organization.'}</Status>
{/if}

<Dialog bind:open title={server ? 'Confirm server sign-in policy' : `Confirm ${subject} sign-in policy`}>
  {#if pending}
    {#if pending.restricted}
      <p>{server ? 'Limit sign-in on this server to these providers.' : `Allow sign-in through these providers for this ${subject}.`}</p>
      <ul>{#each pending.allowedProviders as provider (provider)}<li>{provider}</li>{/each}</ul>
      {#if server}
        <p>Anyone who relies on an excluded provider will lose access.
          {#if !single}This includes organizations without a sign-in restriction. Only organizations with explicit choices appear in the review.{/if}</p>
      {/if}
    {:else}<p>{server ? `Remove the server limit. Existing ${subject} restrictions stay in place.` :
        'Use all enabled providers permitted by the server.'}</p>{/if}
    {#if pending.review}
      <p>The server limit will override sign-in choices in these organizations. Their choices will be kept.</p>
      <ul>{#each pending.review.organizations as org (org)}<li>{org}</li>{/each}</ul>
    {/if}
    {#if error}<Status kind="error">{error}</Status>{/if}
    <Button primary onclick={save} disabled={busy}>{pending.review ? 'Apply to these organizations' :
      server ? 'Confirm server sign-in policy' : 'Confirm sign-in policy'}</Button>
  {/if}
</Dialog>
