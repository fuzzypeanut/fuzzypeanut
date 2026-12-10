<script lang="ts">
  import {onDestroy} from 'svelte'
  import {administration} from '../../sdk-typescript/src/index'
  import Button from '../../design-system/src/Button.svelte'
  import Status from '../../design-system/src/Status.svelte'

  // Discovery and a real sign-in test of one configured adapter, selected only by its provider ID.
  let {organization,providerId,signIn=true}: {organization:string; providerId:string; signIn?:boolean} = $props()
  let discovering = $state(false)
  let testingSignIn = $state(false)
  let discoveryStatus = $state<'passed'|'failed'>()
  let error = $state('')
  const scope = new AbortController()
  onDestroy(() => scope.abort())

  async function testDiscovery() {
    if (discovering) return
    discovering = true
    discoveryStatus = undefined
    try {
      await administration.testProviderDiscovery(organization,providerId,scope.signal)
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
      const result = await administration.beginProviderSignInTest(organization,providerId,scope.signal)
      if (!scope.signal.aborted) window.location.assign(result.authorizationUrl)
    } catch {
      if (!scope.signal.aborted) error = 'The provider sign-in test could not start.'
      testingSignIn = false
    }
  }
</script>

<div class="fp-actions">
  <Button onclick={testDiscovery} disabled={discovering}>Test {providerId} discovery</Button>
  {#if signIn}<Button onclick={testSignIn} disabled={testingSignIn}>Test {providerId} sign-in</Button>{/if}
</div>
{#if discovering}<Status kind="loading">Checking provider discovery…</Status>{/if}
{#if discoveryStatus === 'passed'}<Status kind="success">Provider discovery passed.</Status>{/if}
{#if discoveryStatus === 'failed'}<Status kind="error">Provider discovery could not be verified.</Status>{/if}
{#if error}<Status kind="error">{error}</Status>{/if}
