<script lang="ts">
  import {onDestroy} from 'svelte'
  import {administration, ApiError, type AuthenticationPolicy} from '../../sdk-typescript/src/index'
  import Button from '../../design-system/src/Button.svelte'
  import Dialog from '../../design-system/src/Dialog.svelte'
  import PageHeader from '../../design-system/src/PageHeader.svelte'
  import ProviderAdministration from './ProviderAdministration.svelte'
  import Status from '../../design-system/src/Status.svelte'

  let {organization,discoveryAvailable,providerAdministration}:
    {organization:string; discoveryAvailable:boolean; providerAdministration?:boolean} = $props()
  let current = $state<AuthenticationPolicy>()
  let restricted = $state(false)
  let selected = $state<string[]>([])
  let pending = $state<{restricted:boolean; allowedProviders:string[]; revision:number; requestId:string}>()
  let open = $state(false)
  let busy = $state(false)
  let error = $state('')
  let message = $state('')
  let discovering = $state(false)
  let testingSignIn = $state(false)
  let discoveryStatus = $state<'passed'|'failed'>()
  const scope = new AbortController()
  onDestroy(() => scope.abort())

  async function load(org: string) {
    try {
      const result = await administration.authenticationPolicy(org,scope.signal)
      if (scope.signal.aborted) return
      current = result
      restricted = result.restricted
      selected = result.providers.filter(provider=>provider.enabled && (provider.allowed || provider.id===result.currentProvider))
        .map(provider=>provider.id)
    } catch (failure) {
      if (scope.signal.aborted) return
      current = undefined
      error = failure instanceof ApiError && failure.status === 403
        ? 'You do not have permission to manage sign-in policy for this organization.'
        : 'The organization sign-in policy could not be loaded.'
    }
  }

  $effect(() => { if (organization) void load(organization) })

  async function testDiscovery() {
    if (discovering) return
    discovering = true
    discoveryStatus = undefined
    try {
      await administration.testProviderDiscovery(organization,scope.signal)
      if (!scope.signal.aborted) discoveryStatus = 'passed'
    } catch {
      if (!scope.signal.aborted) discoveryStatus = 'failed'
    } finally { discovering = false }
  }

  async function testSignIn() {
    if (testingSignIn) return
    testingSignIn = true
    error = ''
    try {
      const result = await administration.beginProviderSignInTest(organization,scope.signal)
      if (!scope.signal.aborted) window.location.assign(result.authorizationUrl)
    } catch {
      if (!scope.signal.aborted) error = 'The provider sign-in test could not start.'
      testingSignIn = false
    }
  }

  function prepare(event: SubmitEvent) {
    event.preventDefault()
    if (!current || busy) return
    pending = {restricted,allowedProviders:[...selected],revision:current.revision,requestId:crypto.randomUUID()}
    error = ''
    message = ''
    open = true
  }

  async function save() {
    if (!pending || busy) return
    busy = true
    try {
      await administration.setAuthenticationPolicy(organization,{
        restricted:pending.restricted, allowedProviders:pending.allowedProviders
      },pending.revision,pending.requestId,scope.signal)
      if (scope.signal.aborted) return
      open = false
      pending = undefined
      error = ''
      message = 'Organization sign-in policy updated.'
      await load(organization)
    } catch (failure) {
      if (scope.signal.aborted) return
      if (failure instanceof ApiError && [400,401,403,409].includes(failure.status)) {
        open = false
        pending = undefined
        error = 'The change was rejected. Review the current provider policy.'
        await load(organization)
      } else {
        error = 'The change could not be confirmed. Retrying checks the same request.'
      }
    } finally { busy = false }
  }
</script>

{#if providerAdministration && organization}
  <ProviderAdministration {organization} onchanged={() => load(organization)} />
{/if}

<PageHeader title="Organization sign-in" />
{#if error && !open}<Status kind="error">{error}</Status>{/if}
{#if message}<Status kind="success">{message}</Status>{/if}
{#if current}
  <section class="fp-panel">
    <form class="fp-form" onsubmit={prepare}>
      <label><input type="checkbox" bind:checked={restricted}> Restrict sign-in to selected providers</label>
      {#if restricted}
        <fieldset>
          <legend>Allowed sign-in providers</legend>
          {#each current.providers as provider (provider.id)}
            <label>
              <input type="checkbox" value={provider.id} bind:group={selected}
                disabled={!provider.enabled || provider.id===current.currentProvider}>
              {provider.id}{provider.id===current.currentProvider ? ' (your current provider)' : provider.enabled ? '' : ' (disabled)'}
            </label>
          {/each}
        </fieldset>
      {/if}
      <Button type="submit" disabled={busy}>Review sign-in policy</Button>
    </form>
  </section>
  {#if discoveryAvailable}
    <section class="fp-panel">
      <Button onclick={testDiscovery} disabled={discovering}>Test configured provider discovery</Button>
      <Button onclick={testSignIn} disabled={testingSignIn}>Test configured provider sign-in</Button>
      {#if discovering}<Status kind="loading">Checking provider discovery…</Status>{/if}
      {#if discoveryStatus === 'passed'}<Status kind="success">Provider discovery passed.</Status>{/if}
      {#if discoveryStatus === 'failed'}<Status kind="error">Provider discovery could not be verified.</Status>{/if}
    </section>
  {/if}
{:else if !error}
  <Status kind={organization ? 'loading' : 'empty'}>{organization ? 'Loading sign-in policy…' : 'Select an organization.'}</Status>
{/if}

<Dialog bind:open title="Confirm organization sign-in policy">
  {#if pending}
    {#if pending.restricted}
      <p>Allow sign-in through these providers for this organization.</p>
      <ul>{#each pending.allowedProviders as provider (provider)}<li>{provider}</li>{/each}</ul>
    {:else}<p>Allow all enabled providers for this organization.</p>{/if}
    {#if error}<Status kind="error">{error}</Status>{/if}
    <Button primary onclick={save} disabled={busy}>Confirm sign-in policy</Button>
  {/if}
</Dialog>
