<script lang="ts">
  import core from '../../../contracts/settings/core-appearance-v1.json'
  import {administration, ApiError, type OrganizationProfile} from '../../sdk-typescript/src/index'
  import OrganizationAppearance from './OrganizationAppearance.svelte'
  import Button from '../../design-system/src/Button.svelte'
  import Status from '../../design-system/src/Status.svelte'

  let {organization, single}: {organization: string; single: boolean} = $props()
  const label = $derived(single ? 'Workspace' : 'Organization')
  const subject = $derived(label.toLowerCase())
  let profile = $state<OrganizationProfile>()
  let appearanceRevision = $state<number | null>(null)

  // Both forms write the same organization revision. Only advance a
  // sibling that still holds the exact snapshot our own write replaced.
  function appearanceSaved(previous:number, next:number) {
    if (profile?.revision === previous) profile.revision = next
  }
  let input = $state('')
  let error = $state('')
  let saved = $state(false)
  let busy = $state(false)
  let lifecycle: AbortController
  let attempted: {name: string; revision: number; requestId: string} | undefined

  async function load(org: string, signal: AbortSignal) {
    try {
      const current = await administration.organizationProfile(org, signal)
      if (signal.aborted) return
      profile = current
      input = current.displayName ?? ''
    } catch (failure) {
      if (signal.aborted) return
      profile = undefined
      error = failure instanceof ApiError && failure.status === 403
        ? `You do not have permission to manage this ${subject} profile.`
        : `The ${subject} profile is unavailable.`
    }
  }

  $effect(() => {
    const org = organization
    const controller = new AbortController()
    lifecycle = controller
    if (org) void load(org, controller.signal)
    return () => controller.abort()
  })

  async function save(event: SubmitEvent) {
    event.preventDefault()
    if (!profile || busy || !input.trim()) return
    const org = organization
    const signal = lifecycle.signal
    const name = input.trim()
    if (!attempted || attempted.name !== name) {
      attempted = {name, revision:profile.revision, requestId:crypto.randomUUID()}
    }
    busy = true
    error = ''
    saved = false
    try {
      const result = await administration.updateOrganizationProfile(org, name,
        attempted.revision, attempted.requestId, signal)
      if (signal.aborted) return
      if (appearanceRevision === attempted.revision) appearanceRevision = result.revision
      profile = result
      input = result.displayName ?? ''
      attempted = undefined
      saved = true
    } catch (failure) {
      if (signal.aborted) return
      if (failure instanceof ApiError && failure.status === 409) {
        attempted = undefined
        await load(org, signal)
        if (!signal.aborted && profile) error = `The ${subject} changed. Review the current profile before saving again.`
      } else if (failure instanceof ApiError && [401, 403].includes(failure.status)) {
        attempted = undefined
        profile = undefined
        error = 'Your session or permission could not be verified.'
      } else {
        error = 'The update could not be confirmed. Retrying will check the same request.'
      }
    } finally {
      if (!signal.aborted) busy = false
    }
  }
</script>

<h2>{label} profile</h2>
{#if single}
  <p class="fp-hint">These choices stay with this workspace if you add another one.</p>
{/if}
{#if error}<Status kind="error">{error}</Status>{/if}
{#if saved}<Status kind="success">{label} profile saved.</Status>{/if}
{#if profile}
  <section class="fp-panel">
    <form class="fp-form" onsubmit={save}>
      <label data-setting={core.organizationName.id}>{single ? 'Workspace display name' : core.organizationName.title} <input bind:value={input} required maxlength="120"></label>
      <Button type="submit" primary disabled={busy || !input.trim()}>Save {subject} profile</Button>
    </form>
  </section>
  <OrganizationAppearance {organization} {label} bind:revision={appearanceRevision} onsaved={appearanceSaved} />
{:else if !error}
  <Status kind={organization ? 'loading' : 'empty'}>
    {organization ? 'Loading profile…' : 'Select an organization to view its profile.'}
  </Status>
{/if}
