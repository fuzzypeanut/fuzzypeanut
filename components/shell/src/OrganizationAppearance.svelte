<script lang="ts">
  import core from '../../../contracts/settings/core-appearance-v1.json'
  import { request, ApiError } from '../../sdk-typescript/src/index'
  import Button from '../../design-system/src/Button.svelte'
  import Status from '../../design-system/src/Status.svelte'
  import {defaultTheme, parseTheme, themeFromJson, type Theme, type ThemePolicy} from '../../design-system/src/theme'
  import ThemeFields from './ThemeFields.svelte'
  import AppearancePolicy from './AppearancePolicy.svelte'
  import {watchAppearance, type EffectiveAppearance} from './appearance-policy'
  import {confirmedWrite, UnconfirmedWrite} from './confirmed-write'
  let {organization, label, revision = $bindable(), onsaved}: {
    organization:string; label:string; revision:number | null; onsaved:(previous:number, next:number)=>void
  } = $props()
  const subject = $derived(label.toLowerCase())
  let policy = $state<EffectiveAppearance | null>()
  const locked = $derived(!policy || policy.lockedBy === 'server')
  // Null inherits. Raw JSON and visual controls edit the same draft.
  let draft = $state<Theme | string | null>(null)
  let allowOverrides = $state(true)
  let error = $state('')
  let notice = $state('')
  let busy = $state(false)
  let lifecycle: AbortController
  let attempt: {body:string; revision:number; id:string} | undefined
  // An earlier save may be stored, so a conflict need not come from somebody else. Loading the settings answers it.
  let unconfirmed = false
  const path = '/api/v1/admin/organization-appearance'

  async function load(org: string, signal: AbortSignal) {
    try {
      const result = await request<{revision:number; appearance:ThemePolicy}>(path, {headers:{'X-FP-Organization':org},signal})
      if (signal.aborted) return
      revision = result.revision
      unconfirmed = false
      draft = result.appearance.branding
      allowOverrides = result.appearance.allowOverrides
    } catch {
      if (!signal.aborted) error = label+' appearance is unavailable.'
    }
  }
  $effect(() => {
    const org = organization
    lifecycle = new AbortController()
    const controller = lifecycle
    revision = null
    attempt = undefined
    unconfirmed = false
    error = ''
    notice = ''
    busy = false
    policy = undefined
    if (!org) return
    void load(org,controller.signal)
    const stop = watchAppearance(org, value => {policy = value})
    return () => {controller.abort(); stop()}
  })
  function branding(): Theme | null {
    if (typeof draft === 'string') return draft.trim() ? themeFromJson(draft) : null
    return draft ? parseTheme(draft) : null
  }

  function editTheme() {
    error = ''
    notice = ''
    try {
      // Leaving an empty JSON editor must keep inheritance. Only an
      // explicit customization starts a local copy of the current default.
      draft = typeof draft === 'string' ? branding()
        : parseTheme(policy?.brandingSource === 'server' ? policy.branding : defaultTheme)
    } catch (failure) {
      error = failure instanceof Error ? failure.message : 'The palette is invalid.'
    }
  }

  async function save(event: SubmitEvent) {
    event.preventDefault()
    if (revision === null || busy || locked) return
    const signal = lifecycle.signal
    const org = organization
    let body: string
    error = ''
    notice = ''
    try { body = JSON.stringify({branding:branding(), allowOverrides}) }
    catch (failure) { error = failure instanceof Error ? failure.message : 'The palette is invalid.'; return }
    if (!attempt || attempt.body !== body) attempt = {body,revision,id:crypto.randomUUID()}
    busy = true
    try {
      const command = {method:'PUT', headers:{'X-FP-Organization':org,
        'If-Match':'"' + attempt.revision + '"','Idempotency-Key':attempt.id}, body, signal}
      const result = await confirmedWrite(() => request<{revision:number}>(path, command), signal, {open:unconfirmed})
      if (signal.aborted) return
      onsaved(attempt.revision, result.revision)
      revision = result.revision
      attempt = undefined
      unconfirmed = false
      notice = label+' appearance saved.'
    } catch (failure) {
      if (signal.aborted) return
      const open = failure instanceof UnconfirmedWrite
      if (open) unconfirmed = true
      if ((open || failure instanceof ApiError) && failure.status === 409) {
        attempt = undefined
        await load(org,signal)
        if (!signal.aborted) error = open ? 'Could not confirm the change. Review the current appearance before saving.'
          : `The ${subject} changed. Review the current appearance before saving.`
      } else {
        error = open ? 'Could not confirm the change. Save again to check the result.'
          : `The ${subject} appearance could not be saved.`
      }
    } finally { if (!signal.aborted) busy = false }
  }
</script>
<section class="fp-panel" aria-label={label+' appearance'}>
  <h2>{label} appearance</h2>
  {#if error}<Status kind="error">{error}</Status>{/if}
  {#if notice}<Status kind="success">{notice}</Status>{/if}
  {#if revision !== null}
    <AppearancePolicy {policy} administration />
    <form class="fp-form" onsubmit={save}>
      {#if typeof draft === 'string'}
        <label class="fp-field" data-setting={core.palette.id}>Branding theme JSON
          <textarea class="fp-input" disabled={locked || busy} bind:value={draft} rows="8" maxlength="4096"></textarea>
        </label>
        <p class="fp-hint">Leave the palette empty to inherit the theme and font.</p>
        <Button disabled={locked || busy} onclick={editTheme}>Show theme controls</Button>
      {:else}
        {#if draft}
          <p class="fp-hint">Saving sets this theme and font for the workspace, even if you leave the colors unchanged.
            To follow server defaults again, choose “Use inherited theme and font” and save.</p>
          <ThemeFields bind:draft disabled={locked || busy} fontLabel="Workspace font" />
        {:else}
          <p class="fp-hint">This workspace inherits the server theme and font when available.</p>
          <Button disabled={locked || busy} onclick={editTheme}>Customize theme and font</Button>
        {/if}
        <Button disabled={locked || busy} onclick={() => draft = draft ? JSON.stringify(draft,null,2) : ''}>Edit theme JSON</Button>
      {/if}
      {#if draft !== null}
        <Button disabled={locked || busy} onclick={() => {draft = null; error = ''; notice = ''}}>Use inherited theme and font</Button>
      {/if}
      <label><input type="checkbox" disabled={locked || busy} bind:checked={allowOverrides}> Allow individual palette and typography overrides</label>
      <Button type="submit" primary disabled={locked || busy}>Save {subject} appearance</Button>
    </form>
  {/if}
</section>
