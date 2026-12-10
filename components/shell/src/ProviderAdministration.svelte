<script lang="ts">
  import {onDestroy} from 'svelte'
  import {administration,ApiError,type ConfiguredProviderProfile} from '../../sdk-typescript/src/index'
  import Button from '../../design-system/src/Button.svelte'
  import Dialog from '../../design-system/src/Dialog.svelte'
  import Status from '../../design-system/src/Status.svelte'
  import ProviderTests from './ProviderTests.svelte'

  // Every deployment-approved profile, staged, tested and activated by provider ID. The browser chooses among
  // configured profiles; it never supplies an endpoint, address, client ID or credential.
  let {organization,onchanged}: {organization:string; onchanged?:()=>void} = $props()
  let profiles = $state<ConfiguredProviderProfile[]>([])
  let pending = $state<{profile:ConfiguredProviderProfile; operation:'stage'|'activate'; requestId:string}>()
  let open = $state(false)
  let busy = $state(false)
  let error = $state('')
  const scope = new AbortController()
  onDestroy(() => scope.abort())

  async function load(org:string) {
    try {
      profiles = await administration.configuredProviders(org,scope.signal)
    } catch (failure) {
      if (scope.signal.aborted) return
      profiles = []
      if (!(failure instanceof ApiError && failure.status===403)) error = 'The deployment provider profiles could not be loaded.'
    }
  }

  $effect(() => { void load(organization) })

  function review(profile:ConfiguredProviderProfile, operation:'stage'|'activate') {
    if (busy) return
    error = ''
    pending = {profile,operation,requestId:crypto.randomUUID()}
    open = true
  }

  async function save() {
    if (!pending || busy) return
    busy = true
    error = ''
    try {
      await administration.changeConfiguredProvider(organization,pending.profile.id,pending.operation,
        pending.profile.generation,pending.requestId,scope.signal)
      if (scope.signal.aborted) return
      open = false
      pending = undefined
      await load(organization)
      onchanged?.()
    } catch (failure) {
      if (scope.signal.aborted) return
      error = failure instanceof ApiError && failure.status===409
        ? 'The profile changed or lacks a recent successful sign-in test of this profile from this session.'
        : 'The provider change could not be authorized or confirmed.'
    } finally { busy = false }
  }
</script>

{#each profiles as profile (profile.id)}
  <section class="fp-panel" aria-label={`Deployment provider ${profile.id}`}>
    <h2>Deployment provider {profile.id}</h2>
    <p>{profile.issuer}</p>
    {#if profile.state==='available'}
      <p>Available to stage.</p>
      <Button disabled={busy} onclick={() => review(profile,'stage')}>Review {profile.id} configuration</Button>
    {:else if profile.state==='changed'}
      <Status kind="error">The deployment profile changed since it was staged. Review and stage it again, then test it before activation.</Status>
      <Button disabled={busy} onclick={() => review(profile,'stage')}>Review {profile.id} configuration</Button>
    {:else if profile.state==='staged'}
      <p>Staged and disabled. Complete the provider sign-in test before activation.</p>
      <Button disabled={busy} onclick={() => review(profile,'activate')}>Review {profile.id} activation</Button>
    {:else if profile.state==='active'}
      <Status kind="success">Provider {profile.id} is active.</Status>
    {:else}
      <Status kind="error">The deployment profile conflicts with the registered provider.</Status>
    {/if}
    {#if profile.state!=='conflict'}
      <ProviderTests {organization} providerId={profile.id} signIn={profile.state==='staged'} />
    {/if}
  </section>
{/each}
{#if error && !open}<Status kind="error">{error}</Status>{/if}

<Dialog bind:open title={pending?.operation==='stage' ? 'Stage provider configuration' : 'Activate authentication provider'}>
  {#if pending}
    <div class="fp-form">
      <p>{pending.profile.id} · {pending.profile.issuer}</p>
      {#if pending.profile.endpointReference}<p>Approved endpoint <code>{pending.profile.endpointReference}</code></p>{/if}
      {#if pending.profile.credentialReference}<p>Credential reference <code>{pending.profile.credentialReference}</code></p>{/if}
      <p>Profile <code>{pending.profile.profileId}</code></p>
      <p>{pending.operation==='stage'
        ? 'Register this deployment profile as a disabled provider.'
        : 'Enable this provider for established bindings. Organization sign-in policies still apply.'}</p>
      {#if error}<Status kind="error">{error}</Status>{/if}
      <div class="fp-actions">
        <Button primary disabled={busy} onclick={save}>
          {pending.operation==='stage' ? 'Confirm provider configuration' : 'Confirm provider activation'}
        </Button>
      </div>
    </div>
  {/if}
</Dialog>
