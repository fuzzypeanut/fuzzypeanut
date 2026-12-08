<script lang="ts">
  import {onDestroy} from 'svelte'
  import {administration,ApiError,type ConfiguredProviderProfile} from '../../sdk-typescript/src/index'
  import Button from '../../design-system/src/Button.svelte'
  import Dialog from '../../design-system/src/Dialog.svelte'
  import Status from '../../design-system/src/Status.svelte'

  let {organization,onchanged}: {organization:string; onchanged?:()=>void} = $props()
  let profile = $state<ConfiguredProviderProfile>()
  let pending = $state<{operation:'stage'|'activate'; generation:number; requestId:string}>()
  let open = $state(false)
  let busy = $state(false)
  let error = $state('')
  const scope = new AbortController()
  onDestroy(() => scope.abort())

  async function load(org:string) {
    try {
      profile = await administration.configuredProvider(org,scope.signal)
    } catch (failure) {
      if (scope.signal.aborted) return
      profile = undefined
      if (!(failure instanceof ApiError && failure.status===403)) error = 'The deployment provider profile could not be loaded.'
    }
  }

  $effect(() => { void load(organization) })

  function review(operation:'stage'|'activate') {
    if (!profile || busy) return
    error = ''
    pending = {operation,generation:profile.generation,requestId:crypto.randomUUID()}
    open = true
  }

  async function save() {
    if (!pending || busy) return
    busy = true
    error = ''
    try {
      await administration.changeConfiguredProvider(organization,pending.operation,pending.generation,pending.requestId,scope.signal)
      if (scope.signal.aborted) return
      open = false
      pending = undefined
      await load(organization)
      onchanged?.()
    } catch (failure) {
      if (scope.signal.aborted) return
      error = failure instanceof ApiError && failure.status===409
        ? 'The profile changed or lacks a recent successful sign-in test from this session.'
        : 'The provider change could not be authorized or confirmed.'
    } finally { busy = false }
  }
</script>

{#if profile}
  <section class="fp-panel" aria-label="Deployment provider profile">
    <h2>Deployment provider</h2>
    <p>{profile.id}</p>
    <p>{profile.issuer}</p>
    {#if profile.state==='available'}
      <p>Available to stage.</p>
      <Button disabled={busy} onclick={() => review('stage')}>Review provider configuration</Button>
    {:else if profile.state==='staged'}
      <p>Staged and disabled. Complete the configured provider sign-in test before activation.</p>
      <Button disabled={busy} onclick={() => review('activate')}>Review provider activation</Button>
    {:else if profile.state==='active'}
      <Status kind="success">Provider is active.</Status>
    {:else}
      <Status kind="error">The deployment profile conflicts with the registered provider.</Status>
    {/if}
  </section>
{/if}
{#if error && !open}<Status kind="error">{error}</Status>{/if}

<Dialog bind:open title={pending?.operation==='stage' ? 'Stage provider configuration' : 'Activate authentication provider'}>
  {#if profile && pending}
    <div class="fp-form">
      <p>{profile.id} · {profile.issuer}</p>
      {#if profile.endpointReference}<p>Approved endpoint <code>{profile.endpointReference}</code></p>{/if}
      {#if profile.credentialReference}<p>Credential reference <code>{profile.credentialReference}</code></p>{/if}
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
