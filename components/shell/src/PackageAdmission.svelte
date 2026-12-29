<script lang="ts">
  import {onDestroy} from 'svelte'
  import {administration,ApiError} from '../../sdk-typescript/src/index'
  import {settingsRefusals} from './dependency-error'
  import Button from '../../design-system/src/Button.svelte'
  import Status from '../../design-system/src/Status.svelte'

  let {organization,onadmitted}: {organization:string; onadmitted?:()=>void} = $props()
  let files = $state<FileList>()
  let busy = $state(false)
  let error = $state('')
  let admitted = $state<Awaited<ReturnType<typeof administration.admitPluginPackage>>>()
  const scope = new AbortController()
  onDestroy(() => scope.abort())

  async function admit(event: SubmitEvent) {
    event.preventDefault()
    const file = files?.[0]
    if (busy || !file) return
    error = ''
    admitted = undefined
    if (file.size>256*1024) {
      error = 'Select a signed manifest no larger than 256 KiB.'
      return
    }
    busy = true
    try {
      const manifest = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(await file.arrayBuffer())
      const result = await administration.admitPluginPackage(organization,manifest,scope.signal)
      if (!scope.signal.aborted) {
        admitted = result
        onadmitted?.()
      }
    } catch (failure) {
      if (scope.signal.aborted) return
      const code = failure instanceof ApiError ? failure.code : undefined
      if (failure instanceof ApiError && failure.status===403) error = 'You do not have permission to admit plugins.'
      else if (code==='SETTINGS_DECLARATION_REQUIRED' || code==='CONFIGURATION_CONTRACT_WITHDRAWN' || code==='PROVIDER_PERSONAL_SETTING') error = settingsRefusals[code]
      else if (failure instanceof TypeError || failure instanceof ApiError && [400,409].includes(failure.status))
        error = 'Registry could not verify the signed manifest and staged artifacts.'
      else error = 'Plugin admission could not be confirmed.'
    } finally { busy = false }
  }
</script>

<section class="fp-panel">
  <form class="fp-form" onsubmit={admit}>
    <label>
      Signed plugin manifest
      <input type="file" accept=".json,application/json" bind:files required disabled={busy}>
    </label>
    <p>Registry verifies the publisher signature and the artifacts staged for this deployment.</p>
    <Button type="submit" disabled={busy}>Verify and admit package</Button>
  </form>
  {#if error}<Status kind="error">{error}</Status>{/if}
  {#if admitted}
    <Status kind="success">Admitted {admitted.name} {admitted.version}.</Status>
    <p>Publisher <strong>{admitted.publisher}</strong></p>
    <details>
      <summary>Technical information</summary>
      <p>Plugin <code>{admitted.pluginId}</code></p>
      <p>Architecture <code>{admitted.architecture}</code></p>
      <p>Candidate <code>{admitted.candidate}</code></p>
    </details>
  {/if}
</section>

<style>
  code { overflow-wrap: anywhere; }
</style>
