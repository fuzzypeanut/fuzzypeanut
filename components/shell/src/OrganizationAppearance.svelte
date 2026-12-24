<script lang="ts">
  import core from '../../../contracts/settings/core-appearance-v1.json'
  import { request, ApiError } from '../../sdk-typescript/src/index'
  import Button from '../../design-system/src/Button.svelte'
  import Status from '../../design-system/src/Status.svelte'
  import { themeFromJson, type ThemePolicy } from '../../design-system/src/theme'
  import AppearancePolicy from './AppearancePolicy.svelte'
  import {watchAppearance, type EffectiveAppearance} from './appearance-policy'
  let {organization, revision = $bindable(), onsaved}: {
    organization:string; revision:number | null; onsaved:(previous:number, next:number)=>void
  } = $props()
  let policy = $state<EffectiveAppearance | null>()
  const locked = $derived(!policy || policy.lockedBy === 'server')
  let palette = $state('')
  let allowOverrides = $state(true)
  let error = $state('')
  let notice = $state('')
  let busy = $state(false)
  let lifecycle: AbortController
  let attempt: {body:string; revision:number; id:string} | undefined
  const path = '/api/v1/admin/organization-appearance'

  async function load(org: string, signal: AbortSignal) {
    try {
      const result = await request<{revision:number; appearance:ThemePolicy}>(path, {headers:{'X-FP-Organization':org},signal})
      if (signal.aborted) return
      revision = result.revision
      palette = result.appearance.branding ? JSON.stringify(result.appearance.branding,null,2) : ''
      allowOverrides = result.appearance.allowOverrides
    } catch {
      if (!signal.aborted) error = 'Organization appearance is unavailable.'
    }
  }
  $effect(() => {
    const org = organization
    lifecycle = new AbortController()
    const controller = lifecycle
    revision = null
    attempt = undefined
    error = ''
    notice = ''
    busy = false
    policy = undefined
    if (!org) return
    void load(org,controller.signal)
    const stop = watchAppearance(org, value => {policy = value})
    return () => {controller.abort(); stop()}
  })
  async function save(event: SubmitEvent) {
    event.preventDefault()
    if (revision === null || busy || locked) return
    const signal = lifecycle.signal
    const org = organization
    let branding
    try { branding = palette.trim() ? themeFromJson(palette) : null }
    catch (failure) { error = failure instanceof Error ? failure.message : 'The palette is invalid.'; return }
    const body = JSON.stringify({branding, allowOverrides})
    if (!attempt || attempt.body !== body) attempt = {body,revision,id:crypto.randomUUID()}
    busy = true
    error = ''
    notice = ''
    try {
      const result = await request<{revision:number}>(path, {method:'PUT', headers:{'X-FP-Organization':org,
        'If-Match':'"' + attempt.revision + '"','Idempotency-Key':attempt.id}, body, signal})
      if (signal.aborted) return
      onsaved(attempt.revision, result.revision)
      revision = result.revision
      attempt = undefined
      notice = 'Organization appearance saved.'
    } catch (failure) {
      if (signal.aborted) return
      if (failure instanceof ApiError && failure.status === 409) {
        attempt = undefined
        await load(org,signal)
        if (!signal.aborted) error = 'The organization changed. Review the current appearance before saving.'
      } else error = 'The organization appearance could not be saved.'
    } finally { if (!signal.aborted) busy = false }
  }
</script>
<section class="fp-panel" aria-label="Organization appearance">
  <h2>Organization appearance</h2>
  {#if error}<Status kind="error">{error}</Status>{/if}
  {#if notice}<Status kind="success">{notice}</Status>{/if}
  {#if revision !== null}
    <AppearancePolicy {policy} administration />
    <form class="fp-form" onsubmit={save}>
      <label class="fp-field" data-setting={core.palette.id}>Branding theme JSON <textarea class="fp-input" disabled={locked || busy} bind:value={palette} rows="8" maxlength="4096"></textarea></label>
      <p class="fp-hint">Leave the palette empty to use the selected workspace theme.</p>
      <label><input type="checkbox" disabled={locked || busy} bind:checked={allowOverrides}> Allow individual palette and typography overrides</label>
      <Button type="submit" primary disabled={locked || busy}>Save organization appearance</Button>
    </form>
  {/if}
</section>
